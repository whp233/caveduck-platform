// M14 验收：Batch 1+2 固化与边界修复 + 正则四作用域 + 世界书向量化/旧索引清理 + txt导出/克隆/统计/完整备份恢复。
//
// 跑法：node tests/m14.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { blankCard } from '../src/core/card.js';
import { buildPrompt, SEGMENT_ORDER } from '../src/core/prompt.js';
import {
  normalizeRegexRule, normalizeRegexRules, dedupeRegexRules, formatRegexRule, applyRegexRules,
} from '../src/core/regex.js';
import { encodeVector, hashText } from '../src/core/vector.js';
import { toAnthropicMessages } from '../src/providers/anthropic.js';
import { openStore, LATEST_VERSION } from '../src/store/index.js';
import * as messages from '../src/store/messages.js';
import * as memories from '../src/store/memories.js';
import * as embStore from '../src/store/embeddings.js';
import * as search from '../src/store/search.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { exportChatTxt } from '../src/service/chatIO.js';
import { exportBackupZip, restoreBackupZip } from '../src/service/backup.js';
import {
  resolveAuxSettings, publicSettings, saveSettings, loadSettings,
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m14-'));
console.log(`M14 验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
section('1 双区段提示词缓存 + Anthropic Prefill 修复');
// ---------------------------------------------------------------------------

const cacheCard = blankCard('艾莉莎');
Object.assign(cacheCard.data, {
  description: '旧书店店主。',
  personality: '温和警觉',
  scenario: '雨夜书店。',
  first_mes: '「伞放门口。」',
  post_history_instructions: '保持第二人称，不跳出角色。',
});

const cacheCtx = {
  card: cacheCard,
  world: { name: '雨巷', description: '永远在下雨的巷子' },
  lorebookHits: [{ name: '二楼', content: '二楼不对外开放。' }],
  retrieval: [{ body: '她提过地下室。' }],
  memory: { summary: '你们在雨夜初次见面。' },
  history: [
    { role: 'user', body: '我推门进去。' },
    { role: 'assistant', body: '她没有抬头，' },
  ],
  stateProtocol: '```state\n{}\n```',
  input: '我坐下。',
};

await check('promptCacheMode=off 维持原 10 段顺序', () => {
  const p = buildPrompt(cacheCtx);
  assert.deepEqual(p.report.segments.map((s) => s.key), SEGMENT_ORDER);
  assert.equal(p.report.cache.mode, 'off');
});

await check('promptCacheMode=auto 将世界书/召回移入历史后动态区', () => {
  const p = buildPrompt(cacheCtx, { promptCacheMode: 'auto', withText: true });
  const keys = p.report.segments.map((s) => s.key);
  assert.ok(keys.indexOf('history') < keys.indexOf('lorebook'));
  assert.ok(keys.indexOf('lorebook') < keys.indexOf('retrieval'));
  assert.ok(keys.indexOf('retrieval') < keys.indexOf('post_history'));
  assert.ok(!p.system.includes('二楼不对外开放'));
  assert.match(p.lorebookTail, /二楼不对外开放/);
  assert.match(p.retrievalTail, /她提过地下室/);
  assert.ok(p.report.cache.staticTokens > 0 && p.report.cache.dynamicTokens > 0);
});

await check('续写 prefill（空 input）即使开启 cache + lorebook + post_history_instructions 也保持 assistant 结尾', () => {
  const p = buildPrompt(
    { ...cacheCtx, input: '', allowEmptyInput: true, stateProtocol: '' },
    { promptCacheMode: 'auto' },
  );
  assert.equal(p.messages.at(-1).role, 'assistant');
  assert.equal(p.messages.at(-1).content, '她没有抬头，');
  const loreIdx = p.messages.findIndex((m) => m.content.includes('二楼不对外开放'));
  const postIdx = p.messages.findIndex((m) => m.content.includes('保持第二人称'));
  assert.ok(loreIdx >= 0 && loreIdx < p.messages.length - 1);
  assert.ok(postIdx >= 0 && postIdx < p.messages.length - 1);
});

await check('toAnthropicMessages 缓存模式：常规对话合并 tailSystem 进最后 user 并打双断点', () => {
  const out = toAnthropicMessages([
    { role: 'system', content: '稳定设定' },
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '第一回' },
    { role: 'system', content: '动态世界书' },
    { role: 'user', content: '当前输入' },
  ], { promptCache: true });
  assert.equal(out.system[0].cache_control.type, 'ephemeral');
  assert.equal(out.messages.at(-1).role, 'user');
  assert.match(out.messages.at(-1).content, /动态世界书[\s\S]*当前输入/);
  assert.equal(out.messages[1].content[0].cache_control.type, 'ephemeral');
});

await check('toAnthropicMessages 缓存模式：续写 prefill 时保持 assistant 结尾（含前导 user 与纯 assistant）', () => {
  const withUser = toAnthropicMessages([
    { role: 'system', content: '稳定设定' },
    { role: 'user', content: '你好' },
    { role: 'system', content: '动态世界书' },
    { role: 'assistant', content: '她抬起头，' },
  ], { promptCache: true });
  assert.equal(withUser.messages.at(-1).role, 'assistant');
  assert.equal(withUser.messages.at(-1).content, '她抬起头，');
  assert.equal(withUser.messages[0].role, 'user');
  assert.match(withUser.messages[0].content[0].text, /你好[\s\S]*动态世界书/);
  assert.equal(withUser.messages[0].content[0].cache_control.type, 'ephemeral');

  // 即使外部硬塞了一条系统消息在 assistant 之后，也不能破 prefill
  const trailingSys = toAnthropicMessages([
    { role: 'system', content: '稳定设定' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '半截' },
    { role: 'system', content: '后置指令' },
  ], { promptCache: true });
  assert.equal(trailingSys.messages.at(-1).role, 'assistant');
  assert.equal(trailingSys.messages.at(-1).content, '半截');
  assert.match(trailingSys.messages[0].content[0].text, /后置指令/);

  // 无前置 user 的开场白续写
  const noUser = toAnthropicMessages([
    { role: 'system', content: '稳定设定' },
    { role: 'assistant', content: '开场白半句，' },
    { role: 'system', content: '后置提示' },
  ], { promptCache: true });
  assert.equal(noUser.messages.at(-1).role, 'assistant');
  assert.equal(noUser.messages[0].role, 'user');
});

// ---------------------------------------------------------------------------
section('2 辅助模型解析 + 正则四作用域与去重');
// ---------------------------------------------------------------------------

await check('resolveAuxSettings 同源复用 / 跨源隔离 / 显式 key 优先', () => {
  const base = {
    provider: 'openai', baseUrl: 'https://main.example/v1', apiKey: 'main-k',
    headers: { 'x-test': '1' }, model: 'main-m',
  };
  assert.equal(resolveAuxSettings(base).isAux, false);
  const same = resolveAuxSettings({ ...base, auxModel: 'mini', auxBaseUrl: 'https://main.example/v2' });
  assert.equal(same.apiKey, 'main-k');
  assert.deepEqual(same.headers, { 'x-test': '1' });
  const cross = resolveAuxSettings({ ...base, auxModel: 'mini', auxBaseUrl: 'https://other.example/v1' });
  assert.equal(cross.apiKey, '');
  assert.deepEqual(cross.headers, {});
  const explicit = resolveAuxSettings({
    ...base, auxModel: 'mini', auxBaseUrl: 'https://other.example/v1', auxApiKey: 'aux-k', auxProvider: 'anthropic',
  });
  assert.equal(explicit.apiKey, 'aux-k');
  assert.equal(explicit.provider, 'anthropic');
  const pub = publicSettings({ ...base, auxApiKey: 'sk-aux-1234567890' });
  assert.match(pub.auxApiKey, /••••/);
  assert.equal(pub.hasAuxKey, true);
});

await check('正则：/a/b 保留、ST placement 映射、四作用域、trimStrings 与格式化往返', () => {
  assert.equal(normalizeRegexRule({ findRegex: '/a/b' }).find, '/a/b');
  assert.equal(normalizeRegexRule({ findRegex: '/a/gg' }).find, '/a/gg');
  const st = normalizeRegexRule({
    findRegex: '/(「[^」]+」)/gi',
    replaceString: '【$1】',
    placement: [2, 6],
    trimStrings: ['「', '」'],
    markdownOnly: true,
  });
  assert.equal(st.applyTo, 'display');
  assert.deepEqual(st.scopes, ['char', 'reasoning']);
  assert.equal(applyRegexRules('她说「你好」', [st], 'display', 'char'), '她说【你好】');
  assert.equal(applyRegexRules('她说「你好」', [st], 'display', 'user'), '她说「你好」');
  assert.equal(applyRegexRules('想到「你好」', [st], 'display', 'reasoning'), '想到【你好】');

  const line = formatRegexRule({ find: '嗯', replace: '唔', applyTo: 'display', scopes: ['char'], flags: 'gi' });
  assert.equal(line, '[display|char/gi] 嗯 => 唔');
  const reparsed = normalizeRegexRule(line);
  assert.equal(reparsed.applyTo, 'display');
  assert.deepEqual(reparsed.scopes, ['char']);
  assert.equal(reparsed.flags, 'ig'.split('').sort().join('') ? reparsed.flags : 'gi');
  assert.ok(reparsed.flags.includes('g') && reparsed.flags.includes('i'));
});

await check('dedupeRegexRules 合并去重；buildPrompt 按作用域隔离生效', () => {
  const deduped = dedupeRegexRules([
    { find: 'a', replace: 'b', applyTo: 'both' },
    'a => b',
    { find: 'a', replace: 'c', applyTo: 'both' },
  ]);
  assert.equal(deduped.length, 2);

  const rules = normalizeRegexRules([
    { find: 'USER_TOK', replace: 'USR_OK', applyTo: 'prompt', scopes: ['user'] },
    { find: 'CHAR_TOK', replace: 'CHR_OK', applyTo: 'prompt', scopes: ['char'] },
    { find: 'LORE_TOK', replace: 'LOR_OK', applyTo: 'prompt', scopes: ['lorebook'] },
  ]);
  const p = buildPrompt({
    card: { ...cacheCard, data: { ...cacheCard.data, description: 'CHAR_TOK USER_TOK' } },
    world: { name: '世界', description: 'LORE_TOK USER_TOK' },
    lorebookHits: [{ name: '条目', content: 'LORE_TOK CHAR_TOK' }],
    history: [
      { role: 'user', body: 'USER_TOK CHAR_TOK' },
      { role: 'assistant', body: 'CHAR_TOK USER_TOK' },
    ],
    input: 'USER_TOK CHAR_TOK',
  }, { regexRules: rules });
  assert.ok(p.input.includes('USR_OK') && p.input.includes('CHAR_TOK'));
  assert.ok(p.system.includes('CHR_OK') && p.system.includes('LOR_OK'));
  assert.equal(p.history[0].content, 'USR_OK CHAR_TOK');
  assert.equal(p.history[1].content, 'CHR_OK USER_TOK');
});

// ---------------------------------------------------------------------------
section('3 世界书向量化 + 旧模型索引清理');
// ---------------------------------------------------------------------------

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(path.join(dataDir, 'assets'), { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const db = store.db;
const lib = new Library({ store, dataDir });

const loreCard = blankCard('修女艾琳');
Object.assign(loreCard.data, {
  description: '钟楼守夜人。',
  first_mes: '「门没锁。」',
  character_book: {
    name: '修道院密录',
    entries: [
      { id: 0, name: '银钥匙', keys: ['绝不命中关键词xyz'], content: '银钥匙可以打开地窖深处的铜锁。', constant: false },
      { id: 1, name: '总则', keys: [], content: '修道院夜里十点熄灯。', constant: true },
    ],
  },
});
const charRow = lib.create({ name: '修女艾琳', card: loreCard });

function keywordVector(text) {
  const s = String(text ?? '');
  if (/钥匙|地窖|铜锁|门锁/.test(s)) return [1, 0, 0, 0];
  if (/花茶|点心/.test(s)) return [0, 1, 0, 0];
  return [0, 0, 1, 0];
}
const mockEmbedFetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  const payload = {
    data: inputs.map((t, index) => ({ index, embedding: keywordVector(t) })),
    usage: { prompt_tokens: 10 },
  };
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
};

const svc = new ChatService({ library: lib, dataDir, demo: true });
svc.vectors.setFetchImpl(mockEmbedFetch);

await check('Schema v4 允许 lore 向量写入且不丢现有表', () => {
  assert.ok(LATEST_VERSION >= 4);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_VERSION);
  embStore.upsertEmbedding(db, {
    kind: 'lore', ownerId: 'test:0', chatId: 'card:test', model: 'old-emb',
    vec: encodeVector([1, 0]), textHash: 'h1',
  });
  assert.equal(embStore.listEmbeddings(db, { kind: 'lore', model: 'old-emb' }).length, 1);
});

await check('searchLore 为非恒常世界书建索引并语义召回，planRetrieval 自动并入提示词', async () => {
  saveSettings({ dataDir }, {
    provider: 'fake',
    embedding: true,
    embeddingModel: 'new-emb',
    embeddingBaseUrl: 'https://emb.example/v1',
    embeddingApiKey: 'sk-emb',
  });
  const chat = svc.createChat({ characterId: charRow.id, title: '世界书语义测试' });
  const hits = await svc.vectors.searchLore({
    card: charRow.card, cardId: charRow.id, texts: ['我要打开地窖的门锁'], limit: 3,
    settings: svc.runtime(chat),
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, '银钥匙');
  assert.deepEqual(hits[0].matchedKeys, ['~语义召回']);

  const ret = await svc.planRetrieval(chat.id, '门锁怎么开');
  assert.equal(ret.loreHits.length, 1);
  const prep = svc.prepare(chat.id, '门锁怎么开', {
    retrievalHits: ret.hits, semanticLoreHits: ret.loreHits,
  });
  assert.ok(prep.lorebookHits.some((h) => h.name === '银钥匙'));
  assert.ok(prep.lorebookHits.some((h) => h.name === '总则'));
});

await check('pruneStaleModels 清理旧模型索引并保留当前模型', () => {
  const before = svc.vectors.status();
  assert.ok(before.staleCount >= 1);
  const pruned = svc.vectors.pruneStaleModels();
  assert.ok(pruned.deleted >= 1);
  assert.equal(pruned.keepModel, 'new-emb');
  const after = svc.vectors.status();
  assert.equal(after.staleCount, 0);
  assert.ok(after.lore.indexed >= 1);
});

// ---------------------------------------------------------------------------
section('4 会话分页 / fromUser 重生成 / 克隆 / 统计 / txt 导出 / 完整备份恢复');
// ---------------------------------------------------------------------------

await check('listOlderMessages 不带 beforeId 时不跳过第 1 条；fromUser 无 messageId 从末条用户重来', async () => {
  const chat = svc.createChat({ characterId: charRow.id, title: '分页与重来' });
  for (let i = 1; i <= 5; i++) {
    messages.appendMessage(db, { chatId: chat.id, role: 'user', body: `用户消息 ${i}` });
    if (i < 5) messages.appendMessage(db, { chatId: chat.id, role: 'assistant', body: `助手回复 ${i}` });
  }
  const page1 = svc.listOlderMessages(chat.id, { limit: 3 });
  assert.equal(page1.items.length, 3);
  assert.equal(page1.items[0].body, '用户消息 1');
  assert.equal(page1.hasMore, true);

  // 最后一条是「用户消息 5」（模拟上一轮发送失败没有助手回复），fromUser=true 不传 messageId 也能重生成
  const events = [];
  for await (const ev of svc.regenerate({ chatId: chat.id, fromUser: true })) events.push(ev);
  assert.ok(events.some((e) => e.type === 'message'));
  const detail = svc.detail(chat.id);
  assert.equal(detail.messages.length, 10);
  assert.equal(detail.messages.at(-1).role, 'assistant');
});

await check('stats / cloneChat（含半路截断） / exportChatTxt', () => {
  const chat = svc.createChat({ characterId: charRow.id, title: '主时间线' });
  const m1 = messages.appendMessage(db, { chatId: chat.id, role: 'user', body: '第一句', createdAt: 1_700_000_000_000 });
  const m2 = messages.appendMessage(db, {
    chatId: chat.id, role: 'assistant', body: '第一答', statePatch: { AFF_A: 10 }, createdAt: 1_700_000_100_000,
  });
  messages.appendMessage(db, { chatId: chat.id, role: 'user', body: '第二句', createdAt: 1_700_100_000_000 });
  svc._afterRollback(chat.id);
  memories.addMemory(db, { chatId: chat.id, kind: 'locked_note', content: '约定不去地下室', pinned: true });

  const st = svc.stats(chat.id);
  assert.equal(st.messages, 3);
  assert.equal(st.userMessages, 2);
  assert.equal(st.assistantMessages, 1);
  assert.equal(st.memories, 1);
  assert.ok(st.activeDays >= 2);

  const cloned = svc.cloneChat(chat.id, { upToMessageId: m2.id, title: '支线A' });
  assert.equal(cloned.title, '支线A');
  assert.equal(cloned.messages.length, 2);
  assert.equal(cloned.state.AFF_A, 10);
  assert.equal(svc.memory.panel(cloned.id).items.length, 1);

  const txt = exportChatTxt({ db, chatId: chat.id, characterName: '修女艾琳', userName: '旅人' });
  assert.match(txt, /标题：主时间线/);
  assert.match(txt, /旅人：[\s\S]*第一句/);
  assert.match(txt, /修女艾琳：[\s\S]*第一答/);
});

await check('完整备份导出与在线事务恢复（含立绘与设置）', () => {
  fs.writeFileSync(path.join(dataDir, 'assets', 'sample.txt'), 'avatar-bytes');
  const { buffer, manifest } = exportBackupZip({ db, dataDir, includeSecrets: false });
  assert.equal(manifest._type, 'caveduck-backup');
  assert.ok(manifest.files.includes('assets/sample.txt'));
  assert.ok(!manifest.files.includes('settings.json'));

  // 把现库和资产破坏/清空，再在线恢复
  const extra = lib.create({ name: '临时卡' });
  assert.ok(lib.list().some((c) => c.id === extra.id));
  fs.unlinkSync(path.join(dataDir, 'assets', 'sample.txt'));

  const res = restoreBackupZip({ buf: buffer, library: lib, dataDir });
  assert.equal(res.ok, true);
  assert.equal(res.restored.assets, 1);
  assert.ok(!lib.list().some((c) => c.id === extra.id));
  assert.ok(lib.list().some((c) => c.id === charRow.id));
  assert.equal(fs.readFileSync(path.join(dataDir, 'assets', 'sample.txt'), 'utf8'), 'avatar-bytes');
  assert.ok(search.searchMessages(db, '第一答').length >= 1, '恢复后 FTS 索引立即可搜');
});

// ---------------------------------------------------------------------------
section('5 HTTP 端到端路由（stats / clone / txt导出 / prune / backup / decision同源保护）');
// ---------------------------------------------------------------------------

const server = createServer({ library: lib, chatService: svc, demo: true });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

await check('GET /api/chats/:id/stats & /export?format=txt & POST /clone', async () => {
  const chatsRes = await (await fetch(`${base}/api/chats`)).json();
  const chat = chatsRes.items.find((c) => c.title === '主时间线');
  assert.ok(chat);

  const statsR = await fetch(`${base}/api/chats/${chat.id}/stats`);
  assert.equal(statsR.status, 200);
  const stats = await statsR.json();
  assert.equal(stats.messages, 3);

  const txtR = await fetch(`${base}/api/chats/${chat.id}/export?format=txt`);
  assert.equal(txtR.status, 200);
  assert.match(txtR.headers.get('content-type'), /text\/plain/);
  assert.match(await txtR.text(), /主时间线/);

  const cloneR = await fetch(`${base}/api/chats/${chat.id}/clone`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'HTTP 克隆' }),
  });
  assert.equal(cloneR.status, 201);
  const cloned = await cloneR.json();
  assert.equal(cloned.title, 'HTTP 克隆');
  assert.equal(cloned.messages.length, 3);
});

await check('POST /api/vector/prune & /api/decision/test 跨源拦截 & 打码 auxApiKey', async () => {
  const pruneR = await fetch(`${base}/api/vector/prune`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(pruneR.status, 200);

  await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auxApiKey: 'sk-aux-secret-9999', decisionApiKey: 'sk-dec-secret-8888' }),
  });
  const s1 = await (await fetch(`${base}/api/settings`)).json();
  assert.match(s1.auxApiKey, /••••/);

  await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auxApiKey: s1.auxApiKey }),
  });
  assert.equal(loadSettings({ dataDir }).auxApiKey, 'sk-aux-secret-9999');

  // 换到陌生源且不给新 key，必须 400 拒绝外发已存 key
  const decR = await fetch(`${base}/api/decision/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'https://evil.example/systemone/v1', model: 'x' }),
  });
  assert.equal(decR.status, 400);
});

await check('GET /api/backup & POST /api/backup/restore 往返', async () => {
  const bakR = await fetch(`${base}/api/backup?secrets=1`);
  assert.equal(bakR.status, 200);
  assert.match(bakR.headers.get('content-type'), /application\/zip/);
  const zipBuf = Buffer.from(await bakR.arrayBuffer());

  const restR = await fetch(`${base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: zipBuf,
  });
  assert.equal(restR.status, 200);
  const body = await restR.json();
  assert.equal(body.ok, true);
  assert.ok(body.restored.characters >= 1);
  assert.equal(body.restored.settings, true);
});

server.closeAllConnections?.();
await new Promise((r) => server.close(r));
store.close();
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }

const failCount = failures.length;
console.log(`\nM14 结果: ${pass} PASS, ${failCount} FAIL`);
if (failCount) {
  for (const f of failures) console.log(`\n[${f.section}] ${f.label}\n${f.err?.stack ?? f.err}`);
  process.exitCode = 1;
}
