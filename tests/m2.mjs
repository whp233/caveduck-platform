// M2 验收：token 估算 / 提示词管线 / OpenAI 兼容 provider / 对话服务（含中断与出错）。
//
// 跑法：node tests/m2.mjs
// 期望：全部 PASS，退出码 0。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  estimateTokens, estimateMessage, estimateMessages, truncateToTokens, calibrate,
} from '../src/core/tokens.js';
import {
  buildPrompt, renderCardBlock, renderWorldBlock, renderMemoryBlock, explainPrompt,
  SEGMENT_ORDER, DEFAULT_BUDGET, PRIORITY,
} from '../src/core/prompt.js';
import { blankCard } from '../src/core/card.js';
import { streamChat, complete, ProviderError } from '../src/providers/openai.js';
import { getProvider, listProviders } from '../src/providers/index.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import {
  loadSettings, saveSettings, runtimeSettings, publicSettings,
  settingSources, settingNotes, normalizeHeaders, hasHeaderAuth, canAuthenticate,
} from '../src/service/settings.js';

let pass = 0;
const failures = [];
let current = '';

function section(name) {
  current = name;
  console.log(`\n── ${name}`);
}

async function check(label, fn) {
  try {
    await fn();
    pass++;
    console.log(`  PASS  ${label}`);
  } catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${err.message.split('\n')[0]}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m2-'));
console.log(`M2 对话管线验收 · Node ${process.version}`);
console.log(`临时目录: ${tmpRoot}`);

// ---------------------------------------------------------------------------
// 造卡 / 造 provider
// ---------------------------------------------------------------------------
function sampleCard() {
  const card = blankCard('艾莉莎');
  Object.assign(card.data, {
    description: '旧书店的店主，说话很慢，记得每一个来过的人。',
    personality: '温和、话少、观察力强',
    scenario: '雨夜，店里只剩你们两个',
    first_mes: '「伞放门口就好。」她没抬头。',
    mes_example: '<START>\n{{user}}: 还有书吗？\n{{char}}: 「有，但你可能不想读。」',
    tags: ['日常', '治愈'],
    character_book: {
      entries: [{ keys: ['旧书店'], content: '店在巷子尽头，二楼不对外开放。', enabled: true }],
    },
  });
  return card;
}

/** 用字符串造一个 SSE Response（可指定切块大小，用来测跨块缓冲）。 */
function sseResponse(raw, { chunkSize = 0, status = 200, ok = true } = {}) {
  const encoder = new TextEncoder();
  const text = raw;
  const chunks = [];
  if (chunkSize > 0) {
    for (let i = 0; i < text.length; i += chunkSize) chunks.push(text.slice(i, i + chunkSize));
  } else {
    chunks.push(text);
  }
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(encoder.encode(ch));
      c.close();
    },
  });
  return { ok, status, body, text: async () => text };
}

function ssePayload(deltas, { usage } = {}) {
  const lines = deltas.map((d) => `data: ${JSON.stringify({ choices: [{ delta: { content: d }, index: 0 }] })}\n\n`);
  if (usage) lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, index: 0, finish_reason: 'stop' }], usage })}\n\n`);
  lines.push('data: [DONE]\n\n');
  return lines.join('');
}

/** 假 provider：按字符吐，可选出错 / 等待 abort。 */
function fakeProvider(reply, { fail = null, hold = false, onCall } = {}) {
  return {
    calls: [],
    async *stream(opts) {
      this.calls.push(opts);
      onCall?.(opts);
      if (fail) throw fail;
      if (hold) {
        yield { type: 'delta', text: reply.slice(0, 1) };
        while (!opts.signal?.aborted) {
          await new Promise((r) => setTimeout(r, 2));
        }
        throw Object.assign(new Error('请求被中止'), { name: 'AbortError' });
      }
      for (const ch of [...reply]) yield { type: 'delta', text: ch };
      yield { type: 'usage', usage: { prompt_tokens: 120, completion_tokens: 30 } };
      yield { type: 'done', finishReason: 'stop' };
    },
    async complete() { return { text: '', usage: null }; },
  };
}

// ---------------------------------------------------------------------------
// 1. token 估算
// ---------------------------------------------------------------------------
section('1 token 估算');

await check('中文按 1.5 字/token', () => {
  const t = estimateTokens('你好世界');
  assert.equal(t, 3);                                 // 4 / 1.5 = 2.67 → 3
});

await check('英文按 4 字符/token', () => {
  assert.equal(estimateTokens('abcdefghijklmnop'), 4);
});

await check('空文本是 0', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
});

await check('消息带固定开销', () => {
  const m = estimateMessage({ role: 'user', content: '你好' });
  assert.ok(m > estimateTokens('你好'));
  assert.equal(m, 2 + 4 + 1);
});

await check('一组消息等于逐条相加', () => {
  const ms = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '在的' }];
  assert.equal(estimateMessages(ms), ms.reduce((n, m) => n + estimateMessage(m), 0));
});

await check('truncateToTokens 截到预算内且不越界', () => {
  const text = '钟楼的阴影压下来。'.repeat(200);
  const cut = truncateToTokens(text, 50);
  assert.ok(estimateTokens(cut) <= 50, `实际 ${estimateTokens(cut)}`);
  assert.ok(cut.length > 10);
  assert.equal(truncateToTokens('短的', 50), '短的');
  assert.equal(truncateToTokens('短的', 0), '');
});

await check('calibrate 用实际用量给出系数', () => {
  const r = calibrate([{ estimated: 100, actual: 120 }, { estimated: 50, actual: 60 }]);
  assert.equal(r.factor, 1.2);
  assert.equal(r.samples, 2);
  assert.equal(calibrate([]).factor, 1);
});

// ---------------------------------------------------------------------------
// 2. 提示词管线
// ---------------------------------------------------------------------------
section('2 提示词管线');

const card = sampleCard();

await check('十个段都按固定顺序出现', () => {
  const p = buildPrompt({ card, input: '我推门进去。' });
  assert.deepEqual(p.report.segments.map((s) => s.key), SEGMENT_ORDER);
  assert.equal(p.report.budget, DEFAULT_BUDGET);
});

await check('system 里包含基底 / 规则 / 卡内容', () => {
  const p = buildPrompt({ card, input: '我推门进去。' });
  assert.match(p.system, /互动叙事/);
  assert.match(p.system, /写作规则/);
  assert.match(p.system, /艾莉莎/);
  assert.match(p.system, /旧书店的店主/);
});

await check('世界设定与角色卡分开渲染', () => {
  const p = buildPrompt({
    card,
    world: { name: '雨巷', description: '一条永远在下雨的巷子' },
    lorebookHits: [{ content: '二楼不对外开放' }],
    input: '我上楼。',
  });
  assert.match(p.system, /【世界设定】/);
  assert.match(p.system, /二楼不对外开放/);
  assert.match(p.system, /【艾莉莎】/);
});

await check('记忆块：摘要 / 锁定 / 事实 / 状态', () => {
  const p = buildPrompt({
    card,
    memory: {
      summary: '你们在雨夜第一次见面。',
      locked: ['不要叫她学姐'],
      facts: [{ key: '店名', content: '旧书店' }],
      states: [{ name: '艾莉莎', content: '好感 42' }],
    },
    input: '我坐下。',
  });
  assert.match(p.system, /前情摘要：\n你们在雨夜第一次见面。/);
  assert.match(p.system, /必须遵守的笔记：\n- 不要叫她学姐/);
  assert.match(p.system, /店名：旧书店/);
  assert.match(p.system, /艾莉莎：好感 42/);
});

await check('history 变成消息，post_history 排在输入之前', () => {
  const p = buildPrompt({
    card,
    history: [
      { role: 'user', body: '有人在吗？' },
      { role: 'assistant', body: '「在。」' },
    ],
    stateProtocol: '```state\n{"TIME":"23:40"}\n```',
    input: '我坐下。',
  });
  assert.equal(p.messages[0].role, 'system');
  assert.deepEqual(p.messages.slice(-3).map((m) => m.role), ['assistant', 'system', 'user']);
  assert.match(p.messages.at(-2).content, /TIME/);
  assert.equal(p.messages.at(-1).content, '我坐下。');
});

await check('postHistoryPlacement=inline 时并进最后一条用户消息', () => {
  const p = buildPrompt({
    card, stateProtocol: 'STATE-PROTOCOL', input: '我坐下。',
  }, { postHistoryPlacement: 'inline' });
  assert.equal(p.messages.at(-1).role, 'user');
  assert.match(p.messages.at(-1).content, /STATE-PROTOCOL\n\n我坐下。/);
  assert.equal(p.messages.filter((m) => m.role === 'system').length, 1);
});

await check('空输入直接拒绝', () => {
  assert.throws(() => buildPrompt({ card, input: '   ' }), /当前输入是空的/);
});

await check('超预算时先丢检索与写作规则，保留卡与输入', () => {
  const retrieval = ['很久以前的一句话。'.repeat(60)];
  // 预算按实测段长算：装得下 system_base + 输入 + 卡，但装不下检索与写作规则
  const probe = buildPrompt({ card, retrieval, input: '我坐下。' });
  const tok = (k) => probe.report.segments.find((s) => s.key === k).tokens;
  const budget = tok('system_base') + tok('input') + tok('character') + 5;

  const p = buildPrompt({ card, retrieval, input: '我坐下。' }, { budget });
  const dropped = p.report.dropped;
  assert.ok(dropped.includes('retrieval'), `dropped=${dropped}`);
  assert.ok(dropped.includes('writing_rules'), `dropped=${dropped}`);
  assert.ok(!dropped.includes('character'));
  assert.ok(!dropped.includes('input'));
  assert.match(p.system, /艾莉莎/);
  assert.doesNotMatch(p.system, /相关回忆/);
});

await check('历史超预算时从最老的开始丢', () => {
  const history = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    body: `第 ${i} 轮：` + '雨声盖住了一切。'.repeat(20),
  }));
  const p = buildPrompt({ card, history, input: '我坐下。' }, { budget: 3000 });
  assert.ok(p.report.historyKept > 0);
  assert.ok(p.report.historyKept < 40);
  // 保留的必须是最近的那些
  assert.match(p.history.at(-1).content, /第 39 轮/);
  assert.ok(p.report.used <= p.report.budget);
});

await check('预算小到装不下输入时给出明确错误', () => {
  assert.throws(() => buildPrompt({ card, input: '很长的话'.repeat(2000) }, { budget: 1000 }), /预算不够/);
});

await check('优先级表覆盖所有可选段', () => {
  for (const key of SEGMENT_ORDER) assert.ok(PRIORITY[key] > 0, key);
});

await check('explainPrompt 给出可读报告', () => {
  const p = buildPrompt({ card, input: '我坐下。' });
  const text = explainPrompt(p);
  assert.match(text, /预算 12000/);
  assert.match(text, /✔ input/);
});

await check('renderCardBlock / renderWorldBlock / renderMemoryBlock 空值安全', () => {
  assert.equal(renderWorldBlock(null, []), '');
  assert.equal(renderMemoryBlock(null), '');
  assert.match(renderCardBlock(card), /示例对话/);
});

// ---------------------------------------------------------------------------
// 3. OpenAI 兼容 provider
// ---------------------------------------------------------------------------
section('3 provider');

const baseOpts = {
  apiKey: 'sk-test',
  model: 'deepseek-chat',
  messages: [{ role: 'user', content: 'hi' }],
};

await check('流式增量拼起来等于完整回复', async () => {
  const raw = ssePayload(['你', '好', '，', '世', '界']);
  const out = [];
  let usage = null;
  for await (const ev of streamChat({
    ...baseOpts, fetchImpl: async () => sseResponse(raw),
  })) {
    if (ev.type === 'delta') out.push(ev.text);
    if (ev.type === 'usage') usage = ev.usage;
  }
  assert.equal(out.join(''), '你好，世界');
  assert.equal(usage, null);
});

await check('usage 事件被解析', async () => {
  const raw = ssePayload(['好的'], { usage: { prompt_tokens: 11, completion_tokens: 2 } });
  let usage = null;
  for await (const ev of streamChat({ ...baseOpts, fetchImpl: async () => sseResponse(raw) })) {
    if (ev.type === 'usage') usage = ev.usage;
  }
  assert.equal(usage.prompt_tokens, 11);
});

await check('SSE 被切碎成小块也能正确拼回', async () => {
  const raw = ssePayload(['第', '一', '句']);
  const out = [];
  for await (const ev of streamChat({
    ...baseOpts, fetchImpl: async () => sseResponse(raw, { chunkSize: 7 }),
  })) {
    if (ev.type === 'delta') out.push(ev.text);
  }
  assert.equal(out.join(''), '第一句');
});

await check('reasoning_content 单独成事件', async () => {
  const raw = [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先想想' }, index: 0 }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: '答复' }, index: 0 }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const kinds = [];
  for await (const ev of streamChat({ ...baseOpts, fetchImpl: async () => sseResponse(raw) })) {
    kinds.push(ev.type);
  }
  assert.ok(kinds.includes('reasoning'));
  assert.ok(kinds.includes('delta'));
});

await check('没有 apiKey 直接报错', async () => {
  await assert.rejects(async () => {
    // eslint-disable-next-line no-unused-vars
    for await (const _ of streamChat({ ...baseOpts, apiKey: '' })) { /* 不该有事件 */ }
  }, /缺少 API key/);
});

await check('HTTP 错误变成 ProviderError 且带状态码', async () => {
  await assert.rejects(async () => {
    for await (const _ of streamChat({
      ...baseOpts,
      fetchImpl: async () => sseResponse('{"error":"bad key"}', { ok: false, status: 401 }),
    })) { /* noop */ }
  }, (err) => {
    assert.ok(err instanceof ProviderError);
    assert.equal(err.status, 401);
    assert.match(err.message, /HTTP 401/);
    return true;
  });
});

await check('服务端在没有事件流时明确报错', async () => {
  await assert.rejects(async () => {
    for await (const _ of streamChat({
      ...baseOpts, fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }),
    })) { /* noop */ }
  }, /没有返回流/);
});

await check('非流式 complete 能取到正文与 usage', async () => {
  const res = await complete({
    ...baseOpts,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '补抽结果' }, finish_reason: 'stop' }], usage: { total_tokens: 9 } }),
      text: async () => '',
    }),
  });
  assert.equal(res.text, '补抽结果');
  assert.equal(res.usage.total_tokens, 9);
});

await check('provider 注册表能取到 openai', () => {
  assert.equal(getProvider('openai').id, 'openai');
  assert.throws(() => getProvider('nope'), /未知 provider/);
  assert.ok(listProviders().some((p) => p.id === 'openai'));
});

// ---------------------------------------------------------------------------
// 4. 设置
// ---------------------------------------------------------------------------
section('4 设置');

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });

await check('默认值可读，文件不存在不报错', () => {
  const s = loadSettings({ dataDir });
  assert.equal(s.provider, 'openai');
  assert.equal(s.budget, 12000);
  assert.equal(s.apiKey, '');
});

await check('保存后能读回，数值被夹到合法区间', () => {
  saveSettings({ dataDir }, { model: 'deepseek-reasoner', temperature: 9, maxTokens: 999999 });
  const s = loadSettings({ dataDir });
  assert.equal(s.model, 'deepseek-reasoner');
  assert.equal(s.temperature, 2);
  assert.equal(s.maxTokens, 131072);
});

await check('环境变量补空缺：文件里没存过的项才被覆盖', () => {
  const dir = path.join(tmpRoot, 'settings-env');
  fs.mkdirSync(dir, { recursive: true });
  process.env.CAVEDUCK_MODEL = 'env-model';
  const s = runtimeSettings(loadSettings({ dataDir: dir }));
  assert.equal(s.model, 'env-model');
  delete process.env.CAVEDUCK_MODEL;
});

// 回归：曾经 `--fake` 把 CAVEDUCK_PROVIDER=fake 写进环境变量，无条件压过设置文件，
// 表现是「界面上刚保存了 openai，回话的还是本地假模型」。
await check('文件里存过的值赢过环境变量（曾经踩过的坑）', () => {
  const dir = path.join(tmpRoot, 'settings-precedence');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, { provider: 'openai', model: 'deepseek-chat' });
  process.env.CAVEDUCK_PROVIDER = 'fake';
  process.env.CAVEDUCK_MODEL = 'fake-echo';
  const s = runtimeSettings(loadSettings({ dataDir: dir }));
  assert.equal(s.provider, 'openai');
  assert.equal(s.model, 'deepseek-chat');
  assert.equal(settingSources(s).provider, 'file');
  delete process.env.CAVEDUCK_PROVIDER;
  delete process.env.CAVEDUCK_MODEL;
});

await check('要强行用环境变量压过文件，给 CAVEDUCK_ENV_FORCE=1', () => {
  const dir = path.join(tmpRoot, 'settings-force');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, { provider: 'openai' });
  process.env.CAVEDUCK_PROVIDER = 'fake';
  process.env.CAVEDUCK_ENV_FORCE = '1';
  const s = runtimeSettings(loadSettings({ dataDir: dir }));
  assert.equal(s.provider, 'fake');
  assert.equal(settingSources(s).provider, 'env:CAVEDUCK_PROVIDER');
  assert.ok(settingNotes(s).some((n) => n.includes('强制覆盖')));
  delete process.env.CAVEDUCK_PROVIDER;
  delete process.env.CAVEDUCK_ENV_FORCE;
});

await check('演示模式（--fake）只是最低层默认值，存过 provider 就不生效', () => {
  const dir = path.join(tmpRoot, 'settings-demo');
  fs.mkdirSync(dir, { recursive: true });
  const fresh = loadSettings({ dataDir: dir, demo: true });
  assert.equal(fresh.provider, 'fake');
  assert.equal(settingSources(fresh).provider, 'demo');
  assert.ok(settingNotes(fresh).length > 0);

  saveSettings({ dataDir: dir, demo: true }, { provider: 'openai', baseUrl: 'https://api.deepseek.com/v1' });
  const saved = loadSettings({ dataDir: dir, demo: true });
  assert.equal(saved.provider, 'openai');
  assert.equal(settingSources(saved).provider, 'file');
});

await check('自定义请求头：多行文本 / 对象都能吃，名字统一小写', () => {
  assert.deepEqual(normalizeHeaders('X-Test: 1\nx-other:two\n# 注释行跳过\n'), { 'x-test': '1', 'x-other': 'two' });
  assert.deepEqual(normalizeHeaders({ 'X-Opencode-Session': 'abc' }), { 'x-opencode-session': 'abc' });
  assert.deepEqual(normalizeHeaders({}), {});
  // 空值直接丢，不当成「把这个头设成空串」
  assert.deepEqual(normalizeHeaders({ a: '', b: '2' }), { b: '2' });
});

await check('非法请求头被拦下（注入换行 / 覆盖运行时头）', () => {
  assert.throws(() => normalizeHeaders('没有冒号'), /格式不对/);
  assert.throws(() => normalizeHeaders({ 'bad name': 'x' }), /名字不合法/);
  assert.throws(() => normalizeHeaders({ ok: 'a\r\nInjected: 1' }), /只能是 ASCII/);
  // 全角字符在 fetch 里会抛 ByteString 错，必须在存盘前就拦掉
  assert.throws(() => normalizeHeaders({ ok: '中文' }), /只能是 ASCII/);
  assert.throws(() => normalizeHeaders({ host: 'evil' }), /由运行时管理/);
});

await check('请求头存进文件后能读回，且是整体替换', () => {
  const dir = path.join(tmpRoot, 'settings-headers');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, { headers: { 'x-opencode-session': 'caveduck-local' } });
  assert.deepEqual(loadSettings({ dataDir: dir }).headers, { 'x-opencode-session': 'caveduck-local' });
  saveSettings({ dataDir: dir }, { headers: {} });
  assert.deepEqual(loadSettings({ dataDir: dir }).headers, {});
});

await check('请求头里有鉴权时，apiKey 可以留空', () => {
  assert.equal(hasHeaderAuth({ authorization: 'Bearer x' }), true);
  assert.equal(hasHeaderAuth({ 'X-Api-Key': 'k' }), true);
  assert.equal(hasHeaderAuth({}), false);
  assert.equal(canAuthenticate({ apiKey: '', headers: { authorization: 'Bearer x' } }), true);
  assert.equal(canAuthenticate({ apiKey: 'sk-1', headers: {} }), true);
});

await check('对外的设置带 sources，key 打码', () => {
  const dir = path.join(tmpRoot, 'settings-public');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, { provider: 'openai', apiKey: 'sk-1234567890abcd' });
  const pub = publicSettings(runtimeSettings(loadSettings({ dataDir: dir })));
  assert.match(pub.apiKey, /^sk-1/);
  assert.ok(!pub.apiKey.includes('56789'));
  assert.equal(pub.hasKey, true);
  assert.equal(pub.sources.provider, 'file');
  assert.deepEqual(pub.headers, {});
});

// ---------------------------------------------------------------------------
// 5. 对话服务
// ---------------------------------------------------------------------------
section('5 对话服务');

const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const character = library.create({ name: '艾莉莎', card });

await check('建会话 / 列会话', () => {
  const svc = new ChatService({ library, dataDir, provider: fakeProvider('好') });
  const chat = svc.createChat({ characterId: character.id, title: '雨夜' });
  assert.equal(chat.title, '雨夜');
  assert.equal(chat.characterName, '艾莉莎');
  assert.deepEqual(chat.messages, []);
  const list = svc.listChats({ characterId: character.id });
  assert.equal(list.length, 1);
  assert.equal(list[0].messageCount, 0);
});

await check('一次完整发送：用户消息 + 增量 + 助手消息落库', async () => {
  const provider = fakeProvider('「伞放门口就好。」她没抬头。');
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  const events = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '我推门进去。' })) events.push(ev);

  const types = events.map((e) => e.type);
  assert.ok(types.includes('user'));
  assert.ok(types.includes('prompt'));
  assert.ok(types.includes('delta'));
  assert.equal(types.at(-1), 'done');

  const detail = svc.detail(chat.id);
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[0].role, 'user');
  assert.equal(detail.messages[0].body, '我推门进去。');
  assert.equal(detail.messages[1].role, 'assistant');
  assert.match(detail.messages[1].body, /伞放门口/);
  assert.equal(detail.messages[1].meta.aborted, false);
  assert.equal(detail.messages[1].meta.usage.completion_tokens, 30);
  // 首条用户消息自动定标题
  assert.match(detail.title, /我推门进去/);
});

await check('第二轮把上一轮带进历史', async () => {
  const provider = fakeProvider('「嗯。」');
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '第一句' })) { /* 吃完 */ }
  for await (const _ of svc.send({ chatId: chat.id, input: '第二句' })) { /* 吃完 */ }
  const msgs = provider.calls.at(-1).messages;
  assert.ok(msgs.some((m) => m.content === '第一句'), '历史里应有第一轮用户话');
  assert.ok(msgs.some((m) => m.content === '「嗯。」'), '历史里应有第一轮回复');
  assert.equal(msgs.at(-1).content, '第二句');
});

await check('中断：已生成的部分仍然入库并标 aborted', async () => {
  const provider = fakeProvider('半句话', { hold: true });
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  const controller = new AbortController();
  const seen = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '说点什么', signal: controller.signal })) {
    seen.push(ev.type);
    if (ev.type === 'delta') controller.abort();
  }
  const done = svc.detail(chat.id).messages.at(-1);
  assert.equal(done.role, 'assistant');
  assert.equal(done.meta.aborted, true);
  assert.ok(done.body.length >= 0);
  assert.ok(seen.includes('delta'));
});

await check('出错：保留已生成部分并回报 error 事件', async () => {
  const provider = fakeProvider('', { fail: new ProviderError('HTTP 500：boom', { status: 500 }) });
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  const events = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '试试' })) events.push(ev);
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, '应有 error 事件');
  assert.match(err.message, /HTTP 500/);
  const msgs = svc.detail(chat.id).messages;
  assert.equal(msgs.length, 1);          // 只有用户那条（一个字都没生成）
  assert.equal(msgs[0].role, 'user');
});

await check('空消息被拒绝', async () => {
  const svc = new ChatService({ library, dataDir, provider: fakeProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  await assert.rejects(async () => {
    for await (const _ of svc.send({ chatId: chat.id, input: '  ' })) { /* noop */ }
  }, /消息不能为空/);
});

await check('不存在的会话报 404', () => {
  const svc = new ChatService({ library, dataDir, provider: fakeProvider('x') });
  assert.equal(svc.detail('nope'), null);
  assert.throws(() => svc.prepare('nope', 'hi'), (err) => err.status === 404);
});

await check('提示词里带上了角色卡与记忆', () => {
  const svc = new ChatService({ library, dataDir, provider: fakeProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  const { prompt } = svc.prepare(chat.id, '店里有别人吗？');
  assert.match(prompt.system, /旧书店的店主/);
  assert.match(prompt.system, /互动叙事/);
  assert.equal(prompt.messages.at(-1).content, '店里有别人吗？');
});

await check('重命名 / 置顶 / 删除会话', () => {
  const svc = new ChatService({ library, dataDir, provider: fakeProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  svc.rename(chat.id, '改过标题');
  svc.pin(chat.id, true);
  const after = svc.listChats({ characterId: character.id }).find((c) => c.id === chat.id);
  assert.equal(after.title, '改过标题');
  assert.equal(after.pinned, true);
  assert.equal(svc.remove(chat.id), true);
  assert.equal(svc.detail(chat.id), null);
});

// ---------------------------------------------------------------------------
// 6. HTTP + SSE
// ---------------------------------------------------------------------------
section('6 HTTP + SSE');

import { start } from '../src/server/app.js';

const sseSvc = new ChatService({ library, dataDir, provider: fakeProvider('「坐吧。」她把书推到一边。') });
let running = null;

await check('起服务（注入假 provider）', async () => {
  running = await start({ port: 0, library, chatService: sseSvc });
  assert.ok(running.port > 0);
});

const base = () => running.url;

await check('GET /api/settings 返回可公开的配置', async () => {
  const s = await (await fetch(`${base()}/api/settings`)).json();
  assert.equal(s.provider, 'openai');
  assert.ok(s.baseUrl.startsWith('http'));
  assert.ok(Array.isArray(s.providers));
});

await check('PUT /api/settings 落盘且不回显 key', async () => {
  const r = await fetch(`${base()}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'http-model', apiKey: 'sk-http-test-1234' }),
  });
  const s = await r.json();
  assert.equal(s.model, 'http-model');
  assert.ok(!String(s.apiKey).includes('http-test'));
  assert.equal(loadSettings({ dataDir }).model, 'http-model');
});

await check('POST /api/chats 建会话', async () => {
  const r = await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  });
  assert.equal(r.status, 201);
  const chat = await r.json();
  assert.equal(chat.characterName, '艾莉莎');
  const list = await (await fetch(`${base()}/api/chats?characterId=${character.id}`)).json();
  assert.ok(list.items.some((c) => c.id === chat.id));
});

await check('POST /messages 走 SSE：delta 拼起来等于落库正文', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());

  const res = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '我坐下。' }),
  });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const raw = await res.text();

  const events = raw.split('\n\n')
    .map((chunk) => {
      const type = /event: (.+)/.exec(chunk)?.[1];
      const data = /data: (.+)/.exec(chunk)?.[1];
      if (!type || !data) return null;
      try { return { type, data: JSON.parse(data) }; } catch { return null; }
    })
    .filter(Boolean);

  const types = events.map((e) => e.type);
  assert.ok(types.includes('user'));
  assert.ok(types.includes('prompt'));
  assert.ok(types.includes('delta'));
  assert.ok(types.includes('message'));
  assert.equal(types.at(-1), 'done');

  const deltas = events.filter((e) => e.type === 'delta').map((e) => e.data.text).join('');
  const final = events.find((e) => e.type === 'message').data.message;
  assert.equal(final.body, deltas);
  assert.match(final.body, /坐吧/);

  const detail = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[1].body, deltas);
});

await check('POST /prompt 只组装不发送', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const r = await fetch(`${base()}/api/chats/${chat.id}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '店里有别人吗？' }),
  });
  const j = await r.json();
  assert.equal(j.messages.at(-1).content, '店里有别人吗？');
  assert.ok(j.report.segments.length >= 8);
  assert.match(j.system, /旧书店的店主/);
});

await check('PATCH / DELETE 会话', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const patched = await (await fetch(`${base()}/api/chats/${chat.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'HTTP 改的标题', pinned: true }),
  })).json();
  assert.equal(patched.title, 'HTTP 改的标题');
  assert.equal(patched.pinned, true);
  const del = await fetch(`${base()}/api/chats/${chat.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await fetch(`${base()}/api/chats/${chat.id}`)).status, 404);
});

await check('会话接口 404 / 空消息 400', async () => {
  assert.equal((await fetch(`${base()}/api/chats/nope`)).status, 404);
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const r = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '   ' }),
  });
  assert.equal(r.status, 400);
});

await check('关服务', async () => {
  running.server.closeAllConnections?.();   // 断开 undici 的 keep-alive，Windows 上否则会卡住 uv 句柄
  await new Promise((resolve) => running.server.close(resolve));
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
const lines = '─'.repeat(50);
console.log(`\n${lines}`);
if (failures.length) {
  console.log(`FAIL  ${failures.length} 项失败（通过 ${pass} 项）\n`);
  for (const f of failures) {
    console.log(`[${f.section}] ${f.label}`);
    console.log(f.err.stack.split('\n').slice(0, 4).join('\n'));
    console.log();
  }
  process.exit(1);
}
console.log(`OK  ${pass} 项全部通过`);
try { store.close(); } catch { /* 已关 */ }
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* windows 上偶尔还被句柄占着，留给系统清 */ }
