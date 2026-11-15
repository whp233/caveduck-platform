// M7 验收：设置优先级（填了 key 却走假模型的那个 bug）/ 自定义请求头 / 拉模型列表。
//
// 跑法：node tests/m7.mjs
//
// 这一份的重点不是覆盖率，而是三条「用户能看见的行为」：
//   1. 界面上保存的 provider 不会被 --fake 或环境变量悄悄压回去；
//   2. 自定义请求头真的发送到了配置的地址（本地起一个假网关，验收它收到的头）；
//   3. 模型列表能从网关拉回来，鉴权与自定义头都带对。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { blankCard } from '../src/core/card.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { start } from '../src/server/app.js';
import { buildHeaders, hasAuthHeader } from '../src/providers/auth.js';
import { listOpenAI, listAnthropic, listGemini, listFake } from '../src/providers/models.js';
import { listModels, GATEWAYS, PROVIDERS } from '../src/providers/index.js';
import { streamChat as openaiStream } from '../src/providers/openai.js';
import { streamChat as anthropicStream } from '../src/providers/anthropic.js';
import { streamChat as geminiStream } from '../src/providers/gemini.js';
import { loadSettings, saveSettings, settingSources, runtimeSettings } from '../src/service/settings.js';

let pass = 0;
const failures = [];
let current = '';

function section(name) { current = name; console.log(`\n── ${name}`); }
async function check(label, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${label}`); }
  catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${err.message.split('\n')[0]}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m7-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
console.log(`M7 配置与网关验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
section('1 请求头拼装');
// ---------------------------------------------------------------------------

await check('默认头 + 自定义头；自定义优先', () => {
  const h = buildHeaders({
    provider: 'openai',
    apiKey: 'sk-1',
    custom: { 'X-Opencode-Session': 'abc', 'Content-Type': 'application/x-ndjson' },
    base: { 'content-type': 'application/json' },
  });
  assert.equal(h['x-opencode-session'], 'abc');
  assert.equal(h['content-type'], 'application/x-ndjson');   // 用户能覆盖
  assert.equal(h.authorization, 'Bearer sk-1');
});

await check('自定义头里已有鉴权时，不再塞空 key', () => {
  const h = buildHeaders({ provider: 'openai', apiKey: '', custom: { Authorization: 'Bearer mine' } });
  assert.equal(h.authorization, 'Bearer mine');
  assert.equal(hasAuthHeader(h), true);
});

await check('各家鉴权头位置不同', () => {
  assert.equal(buildHeaders({ provider: 'anthropic', apiKey: 'k' })['x-api-key'], 'k');
  assert.equal(buildHeaders({ provider: 'anthropic', apiKey: 'k' })['anthropic-version'], '2023-06-01');
  assert.equal(buildHeaders({ provider: 'gemini', apiKey: 'k' })['x-goog-api-key'], 'k');
  assert.equal(buildHeaders({ provider: 'openai', apiKey: 'k' }).authorization, 'Bearer k');
});

// ---------------------------------------------------------------------------
section('2 拉模型列表（mock fetch）');
// ---------------------------------------------------------------------------

const jsonResponse = (obj, { ok = true, status = 200 } = {}) => ({
  ok, status, text: async () => JSON.stringify(obj), json: async () => obj,
});

await check('OpenAI 兼容：GET /models，解析 id 与上下文长度，按 id 排序去重', async () => {
  let captured = null;
  const out = await listOpenAI({
    baseUrl: 'https://gw.example/v1/',
    apiKey: 'sk-x',
    headers: { 'x-opencode-session': 'sid' },
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({
        data: [
          { id: 'kimi-k2.7-code', context_length: 200000 },
          { id: 'glm-5.1', context_length: 131072 },
          { id: 'glm-5.1' },
        ],
      });
    },
  });
  assert.equal(captured.url, 'https://gw.example/v1/models');
  assert.equal(captured.init.headers.authorization, 'Bearer sk-x');
  assert.equal(captured.init.headers['x-opencode-session'], 'sid');
  assert.deepEqual(out.items.map((i) => i.id), ['glm-5.1', 'kimi-k2.7-code']);
  assert.equal(out.items[0].contextLength, 131072);
  assert.equal(out.total, 2);
});

await check('OpenAI 兼容：裸数组 / models 字段也能吃', async () => {
  const a = await listOpenAI({ baseUrl: 'http://x/v1', fetchImpl: async () => jsonResponse([{ id: 'a' }, { id: 'b' }]) });
  assert.deepEqual(a.items.map((i) => i.id), ['a', 'b']);
  const b = await listOpenAI({ baseUrl: 'http://x/v1', fetchImpl: async () => jsonResponse({ models: [{ name: 'c' }] }) });
  assert.deepEqual(b.items.map((i) => i.id), ['c']);
});

await check('Anthropic：带 x-api-key 与版本头，读 display_name', async () => {
  let captured = null;
  const out = await listAnthropic({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }], has_more: false });
    },
  });
  assert.match(captured.url, /\/v1\/models\?limit=1000$/);
  assert.equal(captured.init.headers['x-api-key'], 'sk-ant');
  assert.equal(captured.init.headers['anthropic-version'], '2023-06-01');
  assert.equal(out.items[0].label, 'Claude Sonnet 4.5');
});

await check('Gemini：key 只走 x-goog-api-key 头（不进 URL），去掉 models/ 前缀，过滤不支持 generateContent 的', async () => {
  let captured = null;
  const out = await listGemini({
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'g-key',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent'] },
          { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
        ],
      });
    },
  });
  assert.equal(captured.url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(captured.init.headers['x-goog-api-key'], 'g-key');
  assert.ok(!captured.url.includes('key='), 'key 不该出现在 URL 里（会进日志和报错文本）');
  assert.deepEqual(out.items.map((i) => i.id), ['gemini-2.5-pro']);
  assert.equal(out.items[0].contextLength, 1048576);
});

await check('Gemini：自定义鉴权头覆盖默认的 key 头', async () => {
  let captured = null;
  await listGemini({
    baseUrl: 'https://g/v1beta',
    apiKey: 'g-key',
    headers: { 'x-goog-api-key': 'custom' },
    fetchImpl: async (url, init) => { captured = { url, init }; return jsonResponse({ models: [] }); },
  });
  assert.equal(captured.init.headers['x-goog-api-key'], 'custom');
  assert.ok(!captured.url.includes('key='));
});

await check('上游 4xx 变成带状态码的明确错误', async () => {
  await assert.rejects(
    () => listOpenAI({ baseUrl: 'http://x/v1', apiKey: 'k', fetchImpl: async () => jsonResponse({ error: { message: 'bad key' } }, { ok: false, status: 401 }) }),
    /HTTP 401：bad key/,
  );
});

await check('假模型有本地列表；注册表能路由到 listModels', async () => {
  assert.equal((await listFake()).items.length, 2);
  const out = await listModels('fake', {});
  assert.ok(out.items.some((i) => i.id === 'fake-echo'));
  assert.equal(PROVIDERS.fake.canListModels, undefined);   // 注册表原始字段
});

// ---------------------------------------------------------------------------
section('3 三个 provider 真的把自定义头发出去');
// ---------------------------------------------------------------------------

const sseOf = (chunks) => {
  const encoder = new TextEncoder();
  const raw = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({ start(c) { c.enqueue(encoder.encode(raw)); c.close(); } }),
    text: async () => raw,
  };
};

await check('OpenAI：自定义头在请求里，Bearer 仍在', async () => {
  let captured = null;
  for await (const _ of openaiStream({
    baseUrl: 'http://gw/v1', apiKey: 'sk-1', model: 'm', messages: [{ role: 'user', content: 'hi' }],
    headers: { 'x-opencode-session': 's1' },
    fetchImpl: async (url, init) => { captured = init; return sseOf([{ choices: [{ delta: { content: '好' } }] }]); },
  })) { /* drain */ }
  assert.equal(captured.headers['x-opencode-session'], 's1');
  assert.equal(captured.headers.authorization, 'Bearer sk-1');
});

await check('OpenAI：只有自定义鉴权头、没有 apiKey 也能发', async () => {
  let captured = null;
  for await (const _ of openaiStream({
    baseUrl: 'http://gw/v1', apiKey: '', model: 'm', messages: [{ role: 'user', content: 'hi' }],
    headers: { Authorization: 'Bearer from-header' },
    fetchImpl: async (url, init) => { captured = init; return sseOf([]); },
  })) { /* drain */ }
  assert.equal(captured.headers.authorization, 'Bearer from-header');
});

await check('Anthropic：自定义头覆盖默认版本头', async () => {
  let captured = null;
  for await (const _ of anthropicStream({
    baseUrl: 'http://gw/v1', apiKey: 'k', messages: [{ role: 'user', content: 'hi' }],
    headers: { 'anthropic-version': '2025-01-01', 'x-opencode-session': 's2' },
    fetchImpl: async (url, init) => { captured = init; return sseOf([]); },
  })) { /* drain */ }
  assert.equal(captured.headers['anthropic-version'], '2025-01-01');
  assert.equal(captured.headers['x-opencode-session'], 's2');
});

await check('Gemini：自定义头存在时 URL 不带 key', async () => {
  let captured = null;
  for await (const _ of geminiStream({
    baseUrl: 'http://g/v1beta', apiKey: 'k', model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: 'hi' }],
    headers: { authorization: 'Bearer zen' },
    fetchImpl: async (url, init) => { captured = { url, init }; return sseOf([]); },
  })) { /* drain */ }
  assert.ok(!captured.url.includes('key='));
  assert.equal(captured.init.headers.authorization, 'Bearer zen');
});

// ---------------------------------------------------------------------------
section('4 端到端：请求真的发到配置的地址');
// ---------------------------------------------------------------------------

const seen = [];
const gateway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    seen.push({ path: req.url, headers: req.headers, body });
    if (req.url.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'glm-5.1', context_length: 131072 }, { id: 'kimi-k2.7-code', context_length: 200000 }],
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"「伞"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"放门口。」"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":6}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
const gwPort = gateway.address().port;
const gwBase = `http://127.0.0.1:${gwPort}/v1`;

await check('把 baseUrl 指向本地网关，key 与自定义头都送达', async () => {
  saveSettings({ dataDir }, {
    provider: 'openai',
    baseUrl: gwBase,
    model: 'glm-5.1',
    apiKey: 'sk-local-gateway',
    headers: { 'x-opencode-session': 'caveduck-test' },
  });

  const store = openStore({ file: path.join(dataDir, 'platform.db') });
  const library = new Library({ store, dataDir });
  const character = library.create({ name: '艾莉莎', card: blankCard({ name: '艾莉莎' }) });
  const svc = new ChatService({ library, dataDir });
  const chat = svc.createChat({ characterId: character.id });

  const texts = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '我推门进去。' })) {
    if (ev.type === 'delta') texts.push(ev.text);
  }

  const chatCall = seen.find((s) => s.path.endsWith('/chat/completions'));
  assert.ok(chatCall, '应该有一次 chat/completions 请求');
  assert.equal(chatCall.headers['x-opencode-session'], 'caveduck-test');
  assert.equal(chatCall.headers.authorization, 'Bearer sk-local-gateway');
  const payload = JSON.parse(chatCall.body);
  assert.equal(payload.model, 'glm-5.1');
  assert.ok(payload.messages.length >= 2, '提示词里应该有系统消息和用户消息');
  assert.equal(texts.join(''), '「伞放门口。」');

  const detail = svc.detail(chat.id);
  assert.equal(detail.messages.at(-1).body, '「伞放门口。」');
  library.close();
});

// ---------------------------------------------------------------------------
section('5 HTTP：设置来源 / 拉模型列表');
// ---------------------------------------------------------------------------

let running = null;
let library2 = null;
await check('起服务（demo 模式，模拟 --fake 启动的实例）', async () => {
  const store = openStore({ file: path.join(tmpRoot, 'api.db') });
  library2 = new Library({ store, dataDir: tmpRoot });
  running = await start({ port: 0, library: library2, demo: true });
  assert.ok(running.port > 0);
});
const base = () => running.url;
const post = (p, body) => fetch(`${base()}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
});
const put = (p, body) => fetch(`${base()}${p}`, {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
});

await check('GET /api/settings 带 sources / providers / gateways / demoMode', async () => {
  const j = await (await fetch(`${base()}/api/settings`)).json();
  assert.equal(j.demoMode, true);
  assert.equal(j.provider, 'fake');                 // 没存过 = 演示模式
  assert.equal(j.sources.provider, 'demo');
  assert.ok(j.providers.some((p) => p.id === 'openai'));
  assert.ok(j.gateways.some((g) => g.id === 'opencode-go'));
  assert.ok(Array.isArray(j.notes) && j.notes.length > 0);
});

await check('PUT /api/settings 存了 openai，demo 模式不再压回去', async () => {
  const res = await put('/api/settings', { provider: 'openai', baseUrl: gwBase, model: 'glm-5.1', apiKey: 'sk-http' });
  const j = await res.json();
  assert.equal(j.saved, true);
  assert.equal(j.provider, 'openai');
  assert.equal(j.sources.provider, 'file');

  const again = await (await fetch(`${base()}/api/settings`)).json();
  assert.equal(again.provider, 'openai');
  assert.equal(again.hasKey, true);
  assert.ok(!again.apiKey.includes('sk-http'));       // 不回显
});

await check('PUT 回传打码 key 不会覆盖真实 key', async () => {
  const before = await (await fetch(`${base()}/api/settings`)).json();
  await put('/api/settings', { apiKey: before.apiKey });
  const after = await (await fetch(`${base()}/api/settings`)).json();
  assert.equal(after.hasKey, true);
  assert.equal(after.apiKey, before.apiKey);
});

await check('PUT 非法请求头返回 400', async () => {
  const res = await put('/api/settings', { headers: { host: 'evil.example' } });
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.match(j.error, /由运行时管理/);
});

await check('POST /api/models 用保存的配置拉列表（打到本地网关）', async () => {
  const res = await post('/api/models', {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.baseUrl, gwBase);
  assert.equal(j.auth, 'stored-key');
  assert.deepEqual(j.items.map((i) => i.id), ['glm-5.1', 'kimi-k2.7-code']);
  const call = seen.filter((s) => s.path.endsWith('/models')).at(-1);
  assert.equal(call.headers.authorization, 'Bearer sk-http');
});

await check('POST /api/models 用草稿值（未保存的 baseUrl 也能试）', async () => {
  const res = await post('/api/models', { provider: 'openai', baseUrl: `${gwBase}/`, headers: { 'x-draft': '1' } });
  assert.equal(res.status, 200);
  const call = seen.filter((s) => s.path.endsWith('/models')).at(-1);
  assert.equal(call.headers['x-draft'], '1');
  assert.match(res.url ?? '', /^http/);
});

await check('POST /api/models 换地址但没带 key：不带已存 key，直接说清楚', async () => {
  const res = await post('/api/models', { baseUrl: 'http://127.0.0.1:1/v1' });
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.match(j.error, /换了地址又没带 key/);
  // 关键：请求根本没发出去，已存的 key 更没可能被寄到别处
  assert.ok(!seen.some((s) => s.path.includes(':1')));
});

await check('POST /api/models 换了地址但自己带 key：允许，且不读已存 key', async () => {
  const res = await post('/api/models', {
    baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-draft-only',
  });
  assert.equal(res.status, 502);            // 地址不通，但这是「真的去试了」
  const j = await res.json();
  assert.match(j.error, /拉取失败/);
});

await check('POST /api/models 草稿 key 优先于已存 key', async () => {
  const res = await post('/api/models', { baseUrl: gwBase, apiKey: 'sk-second' });
  assert.equal(res.status, 200);
  const call = seen.filter((s) => s.path.endsWith('/models')).at(-1);
  assert.equal(call.headers.authorization, 'Bearer sk-second');
});

await check('text/plain 的请求体不再被接受（挡 CSRF 简单请求）', async () => {
  const res = await fetch(`${base()}/api/models`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ provider: 'fake-probe' }),
  });
  assert.equal(res.status, 415);
});

await check('Host 头不是本机就拒掉（挡 DNS rebinding）', async () => {
  // Node 的 fetch 会自己写 Host，这里用原始 http 请求
  const raw = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: running.port, path: '/api/settings', method: 'GET',
      headers: { host: 'evil.example:8787' },
    }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(raw.status, 403);
  assert.match(raw.body, /只接受 127\.0\.0\.1/);
});

await check('GET /api/models 也能用（读已保存配置）', async () => {
  const res = await fetch(`${base()}/api/models`);
  assert.equal(res.status, 200);
  assert.ok((await res.json()).items.length >= 1);
});

await check('关服务', async () => {
  // 真正的关闭放到最后：第 7 节的回归还要打这台服务
  assert.ok(running?.port > 0);
});

// ---------------------------------------------------------------------------
section('6 网关预设');
// ---------------------------------------------------------------------------

await check('OpenCode Go 预设带 x-opencode-session 与正确的 baseUrl', () => {
  const go = GATEWAYS.find((g) => g.id === 'opencode-go');
  assert.equal(go.baseUrl, 'https://opencode.ai/zen/go/v1');
  assert.equal(go.headers['x-opencode-session'], 'caveduck-local');
  assert.equal(go.provider, 'openai');
  assert.equal(new Set(GATEWAYS.map((g) => g.id)).size, GATEWAYS.length, 'id 不能重复');
});

await check('预设里的 provider 都真实存在', () => {
  for (const g of GATEWAYS) assert.ok(PROVIDERS[g.provider], `${g.id} 指向了不存在的 provider`);
});

// ---------------------------------------------------------------------------
section('7 回归：红队审出来的三个致命');
// ---------------------------------------------------------------------------

const regDir = path.join(tmpRoot, 'regress');
fs.mkdirSync(regDir, { recursive: true });

await check('F1：ChatService.runtime() 保住 explicit，环境变量压不过文件', () => {
  saveSettings({ dataDir: regDir }, {
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-regress',
  });
  const store = openStore({ file: path.join(regDir, 'platform.db') });
  const library = new Library({ store, dataDir: regDir });
  const character = library.create({ name: '回归卡', card: blankCard({ name: '回归卡' }) });
  const svc = new ChatService({ library, dataDir: regDir });
  const chat = svc.createChat({ characterId: character.id });

  process.env.CAVEDUCK_PROVIDER = 'fake';
  process.env.CAVEDUCK_MODEL = 'env-wins';
  try {
    // 这里三个值恰好都等于 DEFAULT_SETTINGS —— 旧代码会误判成「没配过」
    const rt = svc.runtime(chat);
    assert.equal(rt.provider, 'openai');
    assert.equal(rt.model, 'deepseek-chat');
    assert.equal(rt.baseUrl, 'https://api.deepseek.com/v1');
    assert.equal(svc.provider.id, 'openai', 'provider 模块与参数必须一致，不能分裂');
  } finally {
    delete process.env.CAVEDUCK_PROVIDER;
    delete process.env.CAVEDUCK_MODEL;
  }

  // 会话级覆盖也走 mergeSettings，来源记成 chat
  const chat2 = svc.createChat({ characterId: character.id, settings: { model: 'chat-model' } });
  const rt2 = svc.runtime(svc.detail(chat2.id));
  assert.equal(rt2.model, 'chat-model');
  assert.equal(settingSources(rt2).model, 'chat');
  library.close();
});

await check('F2：演示模式的值不会被写进设置文件', () => {
  const dir = path.join(tmpRoot, 'regress-demo');
  fs.mkdirSync(dir, { recursive: true });
  // 演示模式下只改一个别的字段：provider 不能被 demo 层带进文件
  saveSettings({ dataDir: dir, demo: true }, { temperature: 1.3 });
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(file.provider, undefined, '文件里不该出现演示模式塞的 provider');
  assert.equal(loadSettings({ dataDir: dir, demo: false }).provider, 'openai');
  assert.equal(loadSettings({ dataDir: dir, demo: true }).provider, 'fake');
  assert.equal(settingSources(loadSettings({ dataDir: dir, demo: true })).provider, 'demo');
});

await check('S1：显式清空的请求头/ key 不会被环境变量塞回来', () => {
  const dir = path.join(tmpRoot, 'regress-clear');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, { headers: { 'x-a': '1' }, apiKey: 'sk-file' });
  saveSettings({ dataDir: dir }, { headers: {}, apiKey: '' });

  process.env.CAVEDUCK_HEADERS = '{"authorization":"Bearer LEAK"}';
  process.env.CAVEDUCK_API_KEY = 'sk-env';
  try {
    const rt = runtimeSettings(loadSettings({ dataDir: dir }));
    assert.deepEqual(rt.headers, {}, '清空就是清空，不该被环境变量填回来');
    assert.equal(rt.apiKey, '');
  } finally {
    delete process.env.CAVEDUCK_HEADERS;
    delete process.env.CAVEDUCK_API_KEY;
  }
});

await check('S6：未知 provider 存不进文件（PUT 400，文件不变）', async () => {
  const before = JSON.parse(fs.readFileSync(path.join(regDir, 'settings.json'), 'utf8'));
  const res = await put('/api/settings', { provider: 'nope' });
  assert.equal(res.status, 400);
  const after = JSON.parse(fs.readFileSync(path.join(regDir, 'settings.json'), 'utf8'));
  assert.equal(after.provider, before.provider);
});

await check('S4：body 是 JSON null 时当成空补丁，不是 500', async () => {
  const res = await fetch(`${base()}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: 'null',
  });
  assert.equal(res.status, 200);
});

await check('S2：全角字符的请求头存不进去（fetch 会抛 ByteString 错）', () => {
  const dir = path.join(tmpRoot, 'regress-ascii');
  fs.mkdirSync(dir, { recursive: true });
  assert.throws(() => saveSettings({ dataDir: dir }, { headers: { 'x-note': '中文' } }), /ASCII/);
  assert.deepEqual(loadSettings({ dataDir: dir }).headers, {});
});

await check('收尾：关服务与假网关', async () => {
  running.server.closeAllConnections?.();
  await new Promise((r) => running.server.close(r));
  library2.close();
  await new Promise((r) => gateway.close(r));
  assert.ok(true);
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
console.log('\n' + '─'.repeat(50));
if (failures.length) {
  console.log(`FAILED ${failures.length} 项 / 共 ${pass + failures.length}`);
  for (const f of failures) {
    console.log(`\n[${f.section}] ${f.label}\n${f.err.stack}`);
  }
  process.exitCode = 1;
} else {
  console.log(`OK  ${pass} 项全部通过`);
}
fs.rmSync(tmpRoot, { recursive: true, force: true });
