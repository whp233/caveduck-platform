// provider 契约验收：Anthropic / Gemini 原生接口也吐同一套事件（delta / usage / done）。
//
// 跑法：node tests/providers.mjs
import assert from 'node:assert/strict';

import { toAnthropicMessages, streamChat as anthropicStream, complete as anthropicComplete } from '../src/providers/anthropic.js';
import { toGeminiContents, streamChat as geminiStream, complete as geminiComplete } from '../src/providers/gemini.js';
import { ProviderError } from '../src/providers/openai.js';
import { getProvider, listProviders } from '../src/providers/index.js';

let pass = 0;
const failures = [];
let current = '';
function section(n) { current = n; console.log(`\n── ${n}`); }
async function check(label, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${label}`); }
  catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${err.message.split('\n')[0]}`);
  }
}

function sseResponse(raw, { ok = true, status = 200 } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(c) { c.enqueue(encoder.encode(raw)); c.close(); },
  });
  return { ok, status, body, text: async () => raw };
}

const MESSAGES = [
  { role: 'system', content: '你是叙事者。' },
  { role: 'system', content: '状态协议在后。' },
  { role: 'user', content: '我推门进去。' },
  { role: 'assistant', content: '「伞放门口。」' },
  { role: 'assistant', content: '她没抬头。' },
  { role: 'user', content: '我坐下。' },
];

// ---------------------------------------------------------------------------
section('1 Anthropic 适配');
// ---------------------------------------------------------------------------
await check('system 合并到顶层，相邻同角色合并', () => {
  const { system, messages } = toAnthropicMessages(MESSAGES);
  assert.equal(system, '你是叙事者。\n\n状态协议在后。');
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(messages[0].content, /我推门进去/);
  assert.match(messages[1].content, /伞放门口[\s\S]*她没抬头/);
});

await check('空消息被丢掉', () => {
  const { messages } = toAnthropicMessages([{ role: 'user', content: '' }, { role: 'user', content: '有内容' }]);
  assert.equal(messages.length, 1);
});

await check('流式事件映射成 delta / usage / done', async () => {
  const raw = [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"她"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"抬头"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
    '',
    '',
  ].join('\n');

  const got = [];
  for await (const ev of anthropicStream({
    apiKey: 'k', messages: MESSAGES, fetchImpl: async () => sseResponse(raw),
  })) got.push(ev);

  assert.equal(got.filter((e) => e.type === 'delta').map((e) => e.text).join(''), '她抬头');
  assert.ok(got.some((e) => e.type === 'usage' && e.usage.input_tokens === 12));
  assert.ok(got.some((e) => e.type === 'usage' && e.usage.output_tokens === 7));
  assert.equal(got.at(-1).type, 'done');
});

await check('请求头带 x-api-key 与 anthropic-version', async () => {
  let captured = null;
  for await (const _ of anthropicStream({
    apiKey: 'sk-ant',
    messages: MESSAGES,
    fetchImpl: async (url, init) => { captured = { url, init }; return sseResponse(''); },
  })) { /* 空流 */ }
  assert.equal(captured.init.headers['x-api-key'], 'sk-ant');
  assert.equal(captured.init.headers['anthropic-version'], '2023-06-01');
  const body = JSON.parse(captured.init.body);
  assert.match(body.system, /叙事者/);
  assert.ok(!body.messages.some((m) => m.role === 'system'));
});

await check('错误事件抛 ProviderError', async () => {
  const raw = 'data: {"type":"error","error":{"message":"overloaded"}}\n\n';
  await assert.rejects(async () => {
    for await (const _ of anthropicStream({ apiKey: 'k', messages: MESSAGES, fetchImpl: async () => sseResponse(raw) })) { /* noop */ }
  }, /overloaded/);
});

await check('缺 key / HTTP 错误都明确报错', async () => {
  await assert.rejects(async () => {
    for await (const _ of anthropicStream({ apiKey: '', messages: MESSAGES })) { /* noop */ }
  }, /缺少 API key/);

  await assert.rejects(async () => {
    for await (const _ of anthropicStream({
      apiKey: 'k', messages: MESSAGES, fetchImpl: async () => sseResponse('nope', { ok: false, status: 429 }),
    })) { /* noop */ }
  }, (err) => err instanceof ProviderError && err.status === 429);
});

await check('非流式 complete 取第一段文本', async () => {
  const res = await anthropicComplete({
    apiKey: 'k',
    messages: MESSAGES,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ content: [{ type: 'text', text: '补抽' }], stop_reason: 'end_turn', usage: { output_tokens: 3 } }),
      text: async () => '',
    }),
  });
  assert.equal(res.text, '补抽');
  assert.equal(res.usage.output_tokens, 3);
});

// ---------------------------------------------------------------------------
section('2 Gemini 适配');
// ---------------------------------------------------------------------------
await check('角色映射 user / model，system 走 systemInstruction', () => {
  const { systemInstruction, contents } = toGeminiContents(MESSAGES);
  assert.match(systemInstruction.parts[0].text, /叙事者/);
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user']);
});

await check('流式片段拼起来等于完整文本', async () => {
  const raw = [
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"她"}]}}]}',
    '',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"抬头"}]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":2,"totalTokenCount":11}}',
    '',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"。"}]},"finishReason":"STOP"}]}',
    '',
  ].join('\n');

  const got = [];
  for await (const ev of geminiStream({ apiKey: 'g', messages: MESSAGES, fetchImpl: async () => sseResponse(raw) })) got.push(ev);
  assert.equal(got.filter((e) => e.type === 'delta').map((e) => e.text).join(''), '她抬头。');
  const usage = got.find((e) => e.type === 'usage');
  assert.equal(usage.usage.total_tokens, 11);
  assert.equal(got.at(-1).type, 'done');
});

await check('URL 带 model 与 key，body 带 generationConfig', async () => {
  let captured = null;
  for await (const _ of geminiStream({
    apiKey: 'g-key',
    model: 'gemini-test',
    messages: MESSAGES,
    temperature: 0.7,
    maxTokens: 300,
    fetchImpl: async (url, init) => { captured = { url, init }; return sseResponse(''); },
  })) { /* 空流 */ }
  assert.match(captured.url, /models\/gemini-test:streamGenerateContent/);
  // key 走 x-goog-api-key 头，不进 URL（URL 会进日志与报错文本）
  assert.match(captured.init.headers['x-goog-api-key'], /^g-key$/);
  assert.ok(!captured.url.includes('key='), 'URL 里不该出现 key');
  const body = JSON.parse(captured.init.body);
  assert.equal(body.generationConfig.temperature, 0.7);
  assert.equal(body.generationConfig.maxOutputTokens, 300);
  assert.ok(body.systemInstruction);
});

await check('Gemini 错误对象抛 ProviderError', async () => {
  const raw = 'data: {"error":{"message":"quota exceeded"}}\n\n';
  await assert.rejects(async () => {
    for await (const _ of geminiStream({ apiKey: 'k', messages: MESSAGES, fetchImpl: async () => sseResponse(raw) })) { /* noop */ }
  }, /quota exceeded/);
});

await check('非流式 complete', async () => {
  const res = await geminiComplete({
    apiKey: 'k',
    messages: MESSAGES,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '抽好了' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
      }),
      text: async () => '',
    }),
  });
  assert.equal(res.text, '抽好了');
  assert.equal(res.usage.completion_tokens, 3);
});

// ---------------------------------------------------------------------------
section('3 注册表');
// ---------------------------------------------------------------------------
await check('四家 provider 都注册了，且带默认地址/模型', () => {
  const all = listProviders();
  assert.deepEqual(all.map((p) => p.id).sort(), ['anthropic', 'fake', 'gemini', 'openai']);
  for (const p of all) {
    assert.ok('needsKey' in p);
    assert.ok('defaultModel' in p);
  }
  assert.equal(getProvider('anthropic').id, 'anthropic');
  assert.throws(() => getProvider('nope'), /未知 provider/);
});

await check('每家都实现了 stream / complete', () => {
  for (const p of listProviders()) {
    const impl = getProvider(p.id);
    assert.equal(typeof impl.stream, 'function', `${p.id}.stream`);
    assert.equal(typeof impl.complete, 'function', `${p.id}.complete`);
  }
});

// ---------------------------------------------------------------------------
console.log(`\n${'─'.repeat(50)}`);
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
