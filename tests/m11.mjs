// M11 验收：向量记忆（embedding 索引 + 混合召回）+ 决策模型（System One 规划）。
//
// 跑法：node tests/m11.mjs
// 全部离线：embedding / systemone 都用注入的 mock fetch，不打真实网关。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openStore, LATEST_VERSION } from '../src/store/index.js';
import * as embStore from '../src/store/embeddings.js';
import * as messages from '../src/store/messages.js';
import * as memStore from '../src/store/memories.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import {
  hashText, encodeVector, decodeVector, cosine, topK, rrfFuse, normalizeVector,
} from '../src/core/vector.js';
import { embeddingsEndpoint, embed, EmbeddingError } from '../src/providers/embeddings.js';
import {
  deriveDecisionBase, systemOneEndpoint, encodeQuestions, decodeAnswer, decide, DecisionError,
} from '../src/providers/decisions.js';
import { extractQueries, heuristicPlan, DecisionService } from '../src/service/decision.js';
import { VectorService } from '../src/service/vector.js';
import { importCaveduckTurns, normalizeTime } from '../src/service/logImport.js';
import {
  normalizeSettingsPatch, loadSettings, saveSettings, publicSettings, DEFAULT_SETTINGS, SettingsError,
} from '../src/service/settings.js';
import { createServer } from '../src/server/app.js';

let pass = 0;
const failures = [];
let current = '';
function section(name) { current = name; console.log(`\n── ${name}`); }
async function check(label, fn) {
  try {
    await fn();
    pass++;
    console.log(`  PASS  ${label}`);
  } catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${String(err.message).split('\n')[0]}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m11-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
console.log(`M11 验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
// 假 embedding：32 维字符袋，共享汉字越多余弦越高（够测「语义近邻」的顺序）
// ---------------------------------------------------------------------------
const DIM = 32;
function fakeVector(text) {
  const v = new Float32Array(DIM);
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    v[(code * 31 + (code >> 5)) % DIM] += 1;
  }
  return [...normalizeVector(v)];
}
function makeEmbedFetch({ failStatus = 0, reorder = false } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (failStatus) {
      return new Response(JSON.stringify({ error: { message: 'mock failure' } }), { status: failStatus });
    }
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    const data = inputs.map((t, i) => ({ object: 'embedding', index: i, embedding: fakeVector(t) }));
    if (reorder) data.reverse();
    return new Response(JSON.stringify({ object: 'list', model: body.model, data }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}

function makeSystemOneFetch({ answerOverride = null, failStatus = 0 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (failStatus) {
      return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: failStatus });
    }
    const questions = JSON.parse(init.body).questions ?? {};
    const answers = answerOverride ?? Object.fromEntries(Object.entries(questions).map(([name, q]) => [
      name,
      q.type === 'noul'
        ? { type: 'noul', noul: 0.82, confidence: 0.82 }
        : q.type === 'choice'
          ? { type: 'choice', choice: Object.keys(q.criteria)[0], probabilities: Object.fromEntries(Object.keys(q.criteria).map((k, i) => [k, i === 0 ? 0.9 : 0.1])), confidence: 0.9 }
          : { type: 'score', score: 0.62, probabilities: { 0: 0.3, 1: 0.5, 2: 0.2 }, confidence: 0.6 },
    ]));
    return new Response(JSON.stringify({ model: 'mock-decision', answers, usage: { input_tokens: 42 } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------
section('1 向量数学与融合');
// ---------------------------------------------------------------------------

await check('float32 编码 / 解码往返（含 Uint8Array 形态）', () => {
  const src = [0.5, -1.25, 3.14159, 0];
  const buf = encodeVector(src);
  assert.equal(buf.length, 16);
  const back = decodeVector(buf);
  assert.ok(back instanceof Float32Array);
  for (let i = 0; i < src.length; i++) assert.ok(Math.abs(back[i] - src[i]) < 1e-6);
  // node:sqlite 返回的是 Uint8Array，不是 Buffer
  const u8 = new Uint8Array(buf);
  const back2 = decodeVector(u8);
  assert.ok(Math.abs(back2[2] - src[2]) < 1e-6);
  assert.throws(() => decodeVector(Buffer.alloc(3)), /不是 4 的倍数/);
  assert.throws(() => decodeVector(null), /无效/);
});

await check('余弦：相同=1、正交=0、零向量不炸', () => {
  assert.ok(Math.abs(cosine([1, 0, 0], [2, 0, 0]) - 1) < 1e-9);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([0, 0], [1, 1]), 0);
  assert.equal(cosine([], []), 0);
});

await check('topK 排序稳定（同分按 id）', () => {
  const out = topK([{ id: 'b', score: 0.5 }, { id: 'a', score: 0.5 }, { id: 'c', score: 0.9 }], 2);
  assert.deepEqual(out.map((x) => x.id), ['c', 'a']);
});

await check('RRF：两路都命中的排最前，权重可调', () => {
  const fused = rrfFuse([[1, 2, 3], [3, 1, 9]], { k: 60 });
  assert.equal(fused[0].id, 1);           // 两路都在最前
  assert.ok(fused.find((x) => x.id === 9).ranks.length === 1);
  const onlyFirst = rrfFuse([[1], [2]], { weights: [1, 0] });
  assert.deepEqual(onlyFirst.map((x) => x.id), [1]);
});

await check('hashText：稳定、随正文变化', () => {
  assert.equal(hashText('黄铜钥匙'), hashText('黄铜钥匙'));
  assert.notEqual(hashText('黄铜钥匙'), hashText('黄铜钥匙 '));
  assert.match(hashText('x'), /^[0-9a-f]{8}$/);
});

// ---------------------------------------------------------------------------
section('2 迁移与向量仓储');
// ---------------------------------------------------------------------------

const store = openStore({ file: path.join(dataDir, 'platform.db') });
const db = store.db;

await check('迁移到 v3 且 embedding 表存在', () => {
  assert.ok(LATEST_VERSION >= 3);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_VERSION);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(names.includes('embedding'));
});

await check('upsert / get / list / stats 往返', () => {
  embStore.upsertEmbedding(db, {
    kind: 'message', ownerId: 1, chatId: 'c1', model: 'm1', vec: encodeVector([1, 0, 0]), textHash: 'h1', dim: 3,
  });
  const row = embStore.getEmbedding(db, 'message', 1, 'm1');
  assert.ok(row);
  assert.equal(row.dim, 3);
  assert.ok(Math.abs(decodeVector(row.vec)[0] - 1) < 1e-6);
  assert.equal(embStore.listEmbeddings(db, { kind: 'message', chatId: 'c1', model: 'm1' }).length, 1);
  assert.equal(embStore.embeddingStats(db, { kind: 'message', chatId: 'c1', model: 'm1' }).n, 1);
});

await check('同主键 upsert 覆盖指纹与向量', () => {
  embStore.upsertEmbedding(db, {
    kind: 'message', ownerId: 1, chatId: 'c1', model: 'm1', vec: encodeVector([0, 1, 0]), textHash: 'h2', dim: 3,
  });
  assert.equal(embStore.getEmbedding(db, 'message', 1, 'm1').text_hash, 'h2');
  assert.equal(embStore.embeddingStats(db, { kind: 'message', chatId: 'c1', model: 'm1' }).n, 1);
  assert.equal(embStore.deleteEmbedding(db, 'message', 1, 'm1'), 1);
});

await check('messageRowsForIndex 能看出正文变过', () => {
  const lib = new Library({ store, dataDir });
  const ch = lib.create({
    name: '索引测试',
    card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name: '索引测试', description: 'x', first_mes: 'hi' } },
  });
  const chat = store.chats.createChat({ characterId: ch.id, title: 'idx' });
  const m1 = messages.appendMessage(db, { chatId: chat.id, role: 'user', body: '钟楼的黄铜钥匙' });
  const rows1 = embStore.messageRowsForIndex(db, chat.id, 'm1');
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].indexed_hash, null);
  embStore.upsertEmbedding(db, {
    kind: 'message', ownerId: m1.id, chatId: chat.id, model: 'm1',
    vec: encodeVector(fakeVector('钟楼的黄铜钥匙')), textHash: hashText('钟楼的黄铜钥匙'), dim: DIM,
  });
  const rows2 = embStore.messageRowsForIndex(db, chat.id, 'm1');
  assert.equal(rows2[0].indexed_hash, hashText('钟楼的黄铜钥匙'));
  messages.updateMessage(db, m1.id, { role: 'user', body: '钟楼的黄铜钥匙在塔顶' });
  const rows3 = embStore.messageRowsForIndex(db, chat.id, 'm1');
  assert.notEqual(rows3[0].indexed_hash, hashText(rows3[0].body));
  embStore.deleteEmbeddingsForChat(db, chat.id);
  assert.equal(embStore.embeddingStats(db, { chatId: chat.id }).n, 0);
});

// ---------------------------------------------------------------------------
section('3 embedding 客户端');
// ---------------------------------------------------------------------------

await check('端点推导覆盖常见 base 形态', () => {
  assert.equal(embeddingsEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/embeddings');
  assert.equal(embeddingsEndpoint('https://opencode.ai/inference/go/openai/v1/'), 'https://opencode.ai/inference/go/openai/v1/embeddings');
  assert.equal(embeddingsEndpoint('https://x/v1/chat/completions'), 'https://x/v1/embeddings');
  assert.equal(embeddingsEndpoint('https://x/v1/embeddings'), 'https://x/v1/embeddings');
  assert.equal(embeddingsEndpoint(''), '');
});

await check('embed() 解析、按 index 回填、维度校验', async () => {
  const fetchImpl = makeEmbedFetch({ reorder: true });
  const out = await embed({
    baseUrl: 'https://mock/v1', apiKey: 'k', model: 'qwen3-embedding-8b',
    input: ['黄铜钥匙', '门锁'], fetchImpl,
  });
  assert.equal(out.dim, DIM);
  assert.equal(out.vectors.length, 2);
  // reorder 后仍按 index 归位：第一段应更接近「黄铜钥匙」
  assert.ok(cosine(out.vectors[0], fakeVector('黄铜钥匙')) > cosine(out.vectors[1], fakeVector('黄铜钥匙')));
  assert.equal(fetchImpl.calls[0].url, 'https://mock/v1/embeddings');
  assert.equal(fetchImpl.calls[0].body.model, 'qwen3-embedding-8b');
});

await check('embed() 数量不匹配 / HTTP 错误 / 缺模型都报 EmbeddingError', async () => {
  const bad = async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }), { status: 200 });
  await assert.rejects(
    () => embed({ baseUrl: 'https://mock/v1', model: 'm', input: ['a', 'b'], fetchImpl: bad }),
    (e) => e instanceof EmbeddingError && /数量不匹配/.test(e.message),
  );
  await assert.rejects(
    () => embed({ baseUrl: 'https://mock/v1', model: 'm', input: ['a'], fetchImpl: makeEmbedFetch({ failStatus: 404 }) }),
    (e) => e instanceof EmbeddingError && e.status === 404,
  );
  await assert.rejects(
    () => embed({ baseUrl: 'https://mock/v1', model: '', input: ['a'], fetchImpl: makeEmbedFetch() }),
    (e) => e instanceof EmbeddingError && /模型名/.test(e.message),
  );
});

// ---------------------------------------------------------------------------
section('4 决策客户端（System One 协议）');
// ---------------------------------------------------------------------------

await check('端点推导：/openai/v1 -> /systemone/v1/systemone', () => {
  assert.equal(
    deriveDecisionBase('https://opencode.ai/inference/go/openai/v1'),
    'https://opencode.ai/inference/go/systemone/v1',
  );
  assert.equal(systemOneEndpoint('https://opencode.ai/inference/go/systemone/v1'),
    'https://opencode.ai/inference/go/systemone/v1/systemone');
  assert.equal(systemOneEndpoint('https://api.typesafe.ai/v1/systemone'), 'https://api.typesafe.ai/v1/systemone');
  assert.equal(systemOneEndpoint('https://x/v1'), 'https://x/v1/systemone');
});

await check('题目编码成 protocol map（noul / choice / score）', () => {
  const encoded = encodeQuestions([
    { name: 'a', type: 'predicate', instructions: 'i', criteria: { true: 't', false: 'f' } },
    { name: 'b', type: 'choice', instructions: 'i', choices: [{ value: 'x' }, { value: 'y', description: 'yy' }] },
    { name: 'c', type: 'score', instructions: 'i', levels: [{ label: '低' }, { label: '高' }] },
  ]);
  assert.equal(encoded.a.type, 'noul');
  assert.deepEqual(encoded.b.criteria, { x: null, y: 'yy' });
  assert.deepEqual(encoded.c.criteria, ['低', '高']);
  assert.throws(() => encodeQuestions([{ name: 'z', type: 'nope' }]), /未知题型/);
});

await check('答案归一：小数 score 取最近档位、refusal 变 error', () => {
  const q = { name: 's', type: 'score', levels: [{ label: '平静' }, { label: '一般' }, { label: '紧张' }] };
  const out = decodeAnswer(q, { type: 'score', score: 0.62, probabilities: { 0: 0.3, 1: 0.5, 2: 0.2 }, confidence: 0.6 });
  assert.equal(out.level, 1);
  assert.equal(out.value, '一般');
  assert.ok(Math.abs(out.score - 0.62) < 1e-9);
  const ref = decodeAnswer(q, { type: 'refusal', message: 'no' });
  assert.equal(ref.type, 'error');
  assert.equal(ref.reason, 'refusal');
});

await check('decide() 组包与解包（state 字符串、questions map）', async () => {
  const fetchImpl = makeSystemOneFetch();
  const out = await decide({
    baseUrl: 'https://mock/inference/go/systemone/v1',
    apiKey: 'k', model: 'gemini-decision-1',
    state: { 文本: '把黄铜钥匙递给守门人' },
    questions: [{ name: 'ok', type: 'predicate', instructions: '是否提到钥匙' }],
    fetchImpl,
  });
  assert.equal(fetchImpl.calls[0].url, 'https://mock/inference/go/systemone/v1/systemone');
  assert.equal(typeof fetchImpl.calls[0].body.state, 'string');
  assert.equal(fetchImpl.calls[0].body.questions.ok.type, 'noul');
  assert.equal(out.answers.ok.probability, 0.82);
  assert.equal(out.url, 'https://mock/inference/go/systemone/v1/systemone');
});

await check('decide() 少回题目 / HTTP 500 抛 DecisionError', async () => {
  await assert.rejects(
    () => decide({
      baseUrl: 'https://mock/v1', model: 'm', state: 's',
      questions: [{ name: 'a', type: 'predicate' }, { name: 'b', type: 'predicate' }],
      fetchImpl: makeSystemOneFetch({ answerOverride: { a: { type: 'noul', noul: 0.5 } } }),
    }),
    (e) => e instanceof DecisionError && /少回了题目/.test(e.message),
  );
  await assert.rejects(
    () => decide({
      baseUrl: 'https://mock/v1', model: 'm', state: 's',
      questions: [{ name: 'a', type: 'predicate' }],
      fetchImpl: makeSystemOneFetch({ failStatus: 500 }),
    }),
    (e) => e instanceof DecisionError && e.status === 500,
  );
});

// ---------------------------------------------------------------------------
section('5 决策服务：规划与兜底');
// ---------------------------------------------------------------------------

await check('extractQueries：引号优先、去停用词、限长', () => {
  const q = extractQueries('我把「黄铜钥匙」递给守门人，然后问：这座钟楼几点关门？');
  assert.equal(q[0], '黄铜钥匙');
  assert.ok(q.length >= 2 && q.length <= 3);
  assert.ok(!q.includes('我'));
  assert.ok(q.every((s) => s.length >= 2 && s.length <= 16));
  assert.deepEqual(extractQueries('我'), ['我']);     // 全被过滤时退回原文，绝不返回空
});

await check('heuristicPlan：OOC 与 needMemory 的判断', () => {
  const ooc = heuristicPlan('OOC：帮我总结一下前面发生了什么');
  assert.equal(ooc.ooc, true);
  assert.equal(ooc.needMemory, false);
  const normal = heuristicPlan('我记得塔顶有一把黄铜钥匙，你上去看过吗？');
  assert.equal(normal.ooc, false);
  assert.equal(normal.needMemory, true);
  assert.equal(heuristicPlan('嗯').needMemory, false);
});

await check('关闭决策时直接用启发式', async () => {
  const svc = new DecisionService({ db, runtime: () => ({}), providerFor: () => ({}) });
  const plan = await svc.plan({ text: '黄铜钥匙在哪？', settings: { decision: false } });
  assert.equal(plan.mode, 'heuristic');
  assert.equal(plan.needMemory, true);
});

await check('systemone 规划：needMemory / ooc / intent 映射', async () => {
  const svc = new DecisionService({ db, runtime: () => ({}), providerFor: () => ({}) });
  svc.setFetchImpl(makeSystemOneFetch({
    answerOverride: {
      need_memory: { type: 'noul', noul: 0.91 },
      ooc: { type: 'noul', noul: 0.05 },
      intent: { type: 'choice', choice: 'act', probabilities: { act: 0.8, talk: 0.2 }, confidence: 0.8 },
    },
  }));
  const plan = await svc.plan({
    text: '我把黄铜钥匙递给守门人。',
    state: { TIME: '20:05' },
    settings: {
      decision: true, decisionMode: 'systemone', decisionModel: 'gemini-decision-1',
      decisionBaseUrl: 'https://mock/systemone/v1', apiKey: 'k',
    },
  });
  assert.equal(plan.mode, 'systemone');
  assert.equal(plan.needMemory, true);
  assert.equal(plan.ooc, false);
  assert.equal(plan.intent, 'act');
  assert.ok(plan.confidence.needMemory > 0.9);
});

await check('决策接口挂了 → 退回启发式并记录原因', async () => {
  const svc = new DecisionService({ db, runtime: () => ({}), providerFor: () => ({}) });
  svc.setFetchImpl(makeSystemOneFetch({ failStatus: 503 }));
  const plan = await svc.plan({
    text: '黄铜钥匙还挂在门边吗？',
    settings: {
      decision: true, decisionMode: 'systemone', decisionModel: 'm',
      decisionBaseUrl: 'https://mock/v1', apiKey: 'k',
    },
  });
  assert.equal(plan.mode, 'heuristic');
  assert.match(plan.fallbackReason, /503/);
});

// ---------------------------------------------------------------------------
section('6 向量服务：索引、检索、隔离');
// ---------------------------------------------------------------------------

const lib = new Library({ store, dataDir });
const char = lib.create({
  name: '守塔人',
  card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name: '守塔人', description: '守着钟楼', first_mes: '你来了。' } },
});
const chatA = store.chats.createChat({ characterId: char.id, title: 'A' });
const chatB = store.chats.createChat({ characterId: char.id, title: 'B' });
const bodies = ['我在钟楼找到一把黄铜钥匙', '雨夜门锁打不开', '守门人说钥匙在塔顶', '今天天气不错'];
const ids = bodies.map((body) => messages.appendMessage(db, { chatId: chatA.id, role: 'user', body }).id);
messages.appendMessage(db, { chatId: chatB.id, role: 'user', body: '另一个会话的黄铜钥匙' });
memStore.addMemory(db, { chatId: chatA.id, kind: 'key_moment', content: '在钟楼顶层发现黄铜钥匙的来历' });
memStore.addMemory(db, { chatId: chatA.id, kind: 'locked_note', content: '不要提天气' });

const embSettings = {
  embedding: true,
  embeddingModel: 'mock-embed',
  embeddingBaseUrl: 'https://mock/v1',
  embeddingApiKey: 'k',
  embeddingBatch: 2,
};

await check('indexChat 索引消息与 key_moment，分页 remaining 正确', async () => {
  const vs = new VectorService({ db, runtime: () => ({}), providerFor: () => ({}) });
  vs.setFetchImpl(makeEmbedFetch());
  const first = await vs.indexChat(chatA.id, { settings: embSettings, limit: 2 });
  assert.equal(first.indexed, 2);
  assert.equal(first.remaining, 2);
  assert.equal(first.memIndexed, 1);        // 只索引 key_moment，不索引 locked_note
  const second = await vs.indexChat(chatA.id, { settings: embSettings, limit: 10 });
  assert.equal(second.indexed, 2);
  assert.equal(second.remaining, 0);
  assert.equal(second.memIndexed, 0);
  const st = vs.status({ chatId: chatA.id, settings: embSettings });
  assert.equal(st.messages.total, 4);
  assert.equal(st.messages.indexed, 4);
  assert.equal(st.memories.indexed, 1);
});

await check('searchMessages 找回原文，且不串会话', async () => {
  const vs = new VectorService({ db, runtime: () => ({}), providerFor: () => ({}) });
  vs.setFetchImpl(makeEmbedFetch());
  const hits = await vs.searchMessages(chatA.id, ['黄铜钥匙'], { settings: embSettings, limit: 3 });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].body, '我在钟楼找到一把黄铜钥匙');
  assert.ok(hits.every((h) => h.chat_id === chatA.id || h.chat_id === undefined));
  assert.ok(!hits.some((h) => h.body.includes('另一个会话')));
});

await check('searchMemories 只回 key_moment', async () => {
  const vs = new VectorService({ db, runtime: () => ({}), providerFor: () => ({}) });
  vs.setFetchImpl(makeEmbedFetch());
  const hits = await vs.searchMemories(chatA.id, ['黄铜钥匙的来历'], { settings: embSettings, limit: 2 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'key_moment');
});

await check('未开启时 status.enabled=false、indexChat 直接返回 disabled', async () => {
  const vs = new VectorService({ db, runtime: () => ({}), providerFor: () => ({}) });
  const st = vs.status({ chatId: chatA.id, settings: { ...embSettings, embedding: false } });
  assert.equal(st.enabled, false);
  const out = await vs.indexChat(chatA.id, { settings: { ...embSettings, embedding: false } });
  assert.equal(out.reason, 'disabled');
});

await check('embedding 接口报错时只记 lastError，检索返回空而不是抛错', async () => {
  const vs = new VectorService({ db, runtime: () => ({}), providerFor: () => ({}) });
  vs.setFetchImpl(makeEmbedFetch({ failStatus: 500 }));
  await vs.indexChat(chatA.id, { settings: { ...embSettings, embeddingModel: 'other-model' }, limit: 1 });
  assert.match(vs.lastError, /500/);
  const hits = await vs.searchMessages(chatA.id, ['钥匙'], { settings: { ...embSettings, embeddingModel: 'other-model' } });
  assert.deepEqual(hits, []);
});

// ---------------------------------------------------------------------------
section('7 对话集成：混合召回与提示词');
// ---------------------------------------------------------------------------

const svc = new ChatService({ library: lib, dataDir, demo: true });
const chatI = svc.createChat({ characterId: char.id, title: '集成' });
const oldMsg = messages.appendMessage(db, { chatId: chatI.id, role: 'user', body: '塔顶的铜箱里放着黄铜钥匙' });
messages.appendMessage(db, { chatId: chatI.id, role: 'assistant', body: '我记住了。' });
messages.appendMessage(db, { chatId: chatI.id, role: 'user', body: '现在去钟楼。' });

await check('planRetrieval：FTS 命中旧消息并给出 queries', async () => {
  const plan = await svc.planRetrieval(chatI.id, '那把黄铜钥匙你放哪了？', { historyLimit: 1, retrieval: true });
  assert.ok(plan.hits.length >= 1);
  assert.ok(plan.hits.some((h) => h.id === oldMsg.id));
  assert.ok(plan.queries.length >= 1);
  assert.match(plan.note, /decision:/);
});

await check('prepare 注入 retrievalHits，并排掉历史窗口内的消息', async () => {
  const injection = await svc.planRetrieval(chatI.id, '黄铜钥匙', { historyLimit: 2, retrieval: true });
  const { prompt } = svc.prepare(chatI.id, '黄铜钥匙', {
    settingsOverride: { historyLimit: 2, retrieval: true },
    retrievalHits: injection.hits,
    retrievalNote: 'test',
  });
  const text = JSON.stringify(prompt.messages);
  assert.ok(text.includes('塔顶的铜箱'));
  assert.equal(prompt.report.segments.filter((s) => s.key === 'retrieval' && s.kept).length, 1);
});

await check('send() 在 prompt 事件里带召回摘要（demo 假模型，不联网）', async () => {
  const events = [];
  for await (const ev of svc.send({
    chatId: chatI.id,
    input: '黄铜钥匙还在塔顶吗？',
    settingsOverride: { retrieval: true, decision: false, historyLimit: 2 },
  })) {
    events.push(ev);
  }
  const promptEv = events.find((e) => e.type === 'prompt');
  assert.ok(promptEv);
  assert.ok(promptEv.retrieval);
  assert.equal(promptEv.retrieval.mode, 'heuristic');
  assert.ok(promptEv.retrieval.hits >= 1);
  assert.ok(events.some((e) => e.type === 'done'));
});

await check('OOC 轮次跳过召回', async () => {
  const plan = await svc.planRetrieval(chatI.id, 'OOC：帮我总结一下前面的剧情', { retrieval: true });
  assert.equal(plan.hits.length, 0);
  assert.match(plan.note, /decision:skip/);
});

await check('detail() 暴露 vector / decision 状态', () => {
  const d = svc.detail(chatI.id);
  assert.ok(d.vector);
  assert.equal(typeof d.vector.enabled, 'boolean');
  assert.equal(typeof d.decision.enabled, 'boolean');
});

// ---------------------------------------------------------------------------
section('8 设置：新字段的校验、落盘与打码');
// ---------------------------------------------------------------------------

await check('normalizeSettingsPatch 接受新字段并夹紧范围', () => {
  const out = normalizeSettingsPatch({
    embedding: 1, embeddingModel: ' qwen3-embedding-8b ', embeddingBaseUrl: ' https://x/v1 ',
    embeddingBatch: 999, embeddingTimeoutMs: 10,
    decision: 'yes', decisionModel: 'gemini-decision-1', decisionMode: 'systemone', decisionTimeoutMs: 999999,
  });
  assert.equal(out.embedding, true);
  assert.equal(out.embeddingModel, 'qwen3-embedding-8b');
  assert.equal(out.embeddingBaseUrl, 'https://x/v1');
  assert.equal(out.embeddingBatch, 64);
  assert.equal(out.embeddingTimeoutMs, 1000);
  assert.equal(out.decision, true);
  assert.equal(out.decisionTimeoutMs, 120_000);
  assert.throws(() => normalizeSettingsPatch({ decisionMode: 'magic' }), SettingsError);
});

await check('save/load 落盘 roundtrip（稀疏落盘不写默认值）', () => {
  const dir = path.join(tmpRoot, 'settings');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, {
    embedding: true, embeddingModel: 'qwen3-embedding-8b',
    decision: true, decisionModel: 'gemini-decision-1', decisionMode: 'systemone',
  });
  const loaded = loadSettings({ dataDir: dir });
  assert.equal(loaded.embedding, true);
  assert.equal(loaded.embeddingModel, 'qwen3-embedding-8b');
  assert.equal(loaded.decision, true);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.ok(!('temperature' in raw));
  assert.equal(raw.embeddingBatch, undefined);
});

await check('publicSettings 打码两个新 key', () => {
  const pub = publicSettings({
    ...DEFAULT_SETTINGS,
    apiKey: 'sk-main-123456',
    embeddingApiKey: 'sk-embed-abcdef',
    decisionApiKey: 'sk-decide-zzzzzz',
  });
  assert.ok(!pub.embeddingApiKey.includes('abcdef'));
  assert.ok(pub.embeddingApiKey.includes('••••'));
  assert.equal(pub.hasEmbeddingKey, true);
  assert.equal(pub.hasDecisionKey, true);
  assert.ok(!pub.decisionApiKey.includes('zzzzzz'));
});

// ---------------------------------------------------------------------------
section('9 HTTP 接口');
// ---------------------------------------------------------------------------

const server = createServer({ library: lib });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const getJson = async (p, init) => {
  const r = await fetch(`${base}${p}`, init);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
};

await check('GET /api/vector/status 返回索引进度与决策配置', async () => {
  const out = await getJson(`/api/vector/status?chatId=${encodeURIComponent(chatI.id)}`);
  assert.equal(out.status, 200);
  assert.ok(out.json.messages);
  assert.ok('enabled' in out.json);
  assert.ok(out.json.decision);
  assert.ok(out.json.decision.endpoint.endsWith('/systemone'));
});

await check('POST /api/vector/reindex 未开启时 400 且消息可读', async () => {
  const out = await getJson('/api/vector/reindex', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId: chatI.id, force: true }),
  });
  assert.equal(out.status, 400);
  assert.match(out.json.error, /向量记忆没开启/);
});

await check('POST /api/vector/reindex 缺 chatId 时 400', async () => {
  const out = await getJson('/api/vector/reindex', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(out.status, 400);
  assert.match(out.json.error, /chatId/);
});

await check('POST /api/embeddings/test 缺模型时 400（不打网络）', async () => {
  const out = await getJson('/api/embeddings/test', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: 'https://mock/v1' }),
  });
  assert.equal(out.status, 400);
  assert.match(out.json.error, /模型名|凭据/);
});

server.close();

// ---------------------------------------------------------------------------
section('10 历史对话导入（chatlogs -> 本地会话）');
// ---------------------------------------------------------------------------

const importChat = svc.createChat({ characterId: char.id, title: '导入测试' });

await check('导入 3 轮：消息数、状态、摘要、压缩进度都对', () => {
  const out = importCaveduckTurns({
    db,
    chatId: importChat.id,
    turns: [
      { id: 1, chatCount: 1, createdAt: '2026-11-18T07:05:11Z', user: '第一句', assistant: '第一答', widgetValue: { TIME: 'PM 8:05', AFF_A: '12' } },
      { id: 2, chatCount: 2, createdAt: '2026-11-19T07:00:00Z', user: '第二句', assistant: '第二答', widgetValue: { TIME: '09:30' } },
      { id: 3, chatCount: 3, createdAt: '2026-11-20T07:00:00Z', user: '第三句', assistant: '第三答' },
    ],
    latest: { state: { TIME: 'PM 10:15', LOC: '钟楼' }, longTermMemory: '长期记忆正文', shortTermMemory: '短期记忆正文' },
    keepRecent: 2,
  });
  assert.equal(out.turns, 3);
  assert.equal(out.messages, 6);
  assert.equal(out.stateKeys.length, 2);
  const rows = messages.listMessages(db, importChat.id, { limit: 100 });
  assert.equal(rows.length, 6);
  assert.equal(rows[0].body, '第一句');
  assert.deepEqual(rows[1].state_patch, { TIME: '20:05', AFF_A: 12 });
  const chat = store.chats.getChat(importChat.id);
  assert.equal(chat.summary, '长期记忆正文');
  assert.equal(chat.state.TIME, '22:15');
  assert.ok(chat.compacted_through_id > 0);
  const counts = memStore.memoryCounts(db, importChat.id);
  assert.ok(counts.key_moment >= 1);
});

await check('normalizeTime 兼顾 12/24 小时', () => {
  assert.equal(normalizeTime('PM 8:05'), '20:05');
  assert.equal(normalizeTime('AM 12:30'), '00:30');
  assert.equal(normalizeTime('09:30'), '09:30');
  assert.equal(normalizeTime('下午'), '下午');
});

section('11 搜卡 / chatlogs 路由（stub puller，不打网络）');

const stubPuller = {
  async searchCards({ q }) {
    return { items: [{ characterId: '11111111-2222-3333-4444-555555555555', name: `搜索结果:${q}`, tags: ['学院'] }], total: 1, page: 1, hasMore: false };
  },
  async browseCards() {
    return { items: [{ characterId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: '热门卡' }], total: 1, page: 1, hasMore: false };
  },
  async pullChatlogs({ sessionId }) {
    return {
      sessionId, total: 2, pages: 1,
      turns: [
        { user: 'u1', assistant: 'a1', createdAt: '2026-11-01T00:00:00Z' },
        { user: 'u2', assistant: 'a2', createdAt: '2026-11-02T00:00:00Z' },
      ],
      latest: { state: { TIME: '08:00' }, longTermMemory: 'ltm' },
    };
  },
  async pull() { return { platform: 'caveduck', targetKind: 'character', targetId: 'x' }; },
};
const server2 = createServer({ library: lib, puller: stubPuller });
await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
const base2 = `http://127.0.0.1:${server2.address().port}`;
const post2 = async (p, body) => {
  const r = await fetch(`${base2}${p}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

await check('POST /api/platform/search 走的是 puller.searchCards', async () => {
  const out = await post2('/api/platform/search', { q: '学院' });
  assert.equal(out.status, 200);
  assert.equal(out.json.items[0].name, '搜索结果:学院');
});

await check('POST /api/platform/browse 返回热门列表', async () => {
  const out = await post2('/api/platform/browse', { view: 'popular' });
  assert.equal(out.status, 200);
  assert.equal(out.json.items[0].name, '热门卡');
});

await check('POST /api/platform/chatlogs 只回预览与总数', async () => {
  const out = await post2('/api/platform/chatlogs', { sessionId: 'sess-9' });
  assert.equal(out.status, 200);
  assert.equal(out.json.total, 2);
  assert.equal(out.json.preview.length, 2);
  assert.equal(out.json.latest.longTermMemory, 'ltm');
  // 没要 sessionId 时直接 400
  const bad = await post2('/api/platform/chatlogs', {});
  assert.equal(bad.status, 400);
});

server2.close();

// ---------------------------------------------------------------------------
store.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

const failCount = failures.length;
console.log(`\nM11 结果: ${pass} PASS, ${failCount} FAIL`);
if (failCount) {
  for (const f of failures) {
    console.log(`\n[${f.section}] ${f.label}\n${f.err?.stack ?? f.err}`);
  }
  process.exitCode = 1;
}
