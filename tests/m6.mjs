// M6 验收：重生成 / 续写 / 编辑消息 / 提示词全文检查器。
//
// 跑法：node tests/m6.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { blankCard } from '../src/core/card.js';
import { openStore } from '../src/store/index.js';
import * as search from '../src/store/search.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { start } from '../src/server/app.js';
import * as echo from '../src/providers/fake.js';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m6-'));
console.log(`M6 打磨验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------
const WIDGET = {
  enabled: true,
  template: '<p>{{TIME}} {{MEMO}}</p>',
  labels: {},
  state_vars: ['TIME', 'MEMO', 'AFF_A'],
  var_doc: {},
};

function cardWithWidget(name = '艾莉莎') {
  const card = blankCard(name);
  Object.assign(card.data, {
    description: '旧书店的店主。',
    first_mes: '「伞放门口就好。」',
    extensions: { widget: structuredClone(WIDGET) },
  });
  return card;
}

/** 固定文本的 provider（可记录调用参数）。 */
function fixedProvider(text, { extra = null } = {}) {
  return {
    calls: [],
    async *stream(opts) {
      this.calls.push(opts);
      for (const ch of [...text]) yield { type: 'delta', text: ch };
      if (extra) for (const ch of [...extra]) yield { type: 'delta', text: ch };
      yield { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 5 } };
      yield { type: 'done' };
    },
    async complete() { return { text: '' }; },
  };
}

// ---------------------------------------------------------------------------
// 1. 重生成
// ---------------------------------------------------------------------------
section('1 重生成');

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const character = library.create({ name: '艾莉莎', card: cardWithWidget() });

await check('重生成最后一条：消息数不变、正文换成新的', async () => {
  let n = 0;
  const provider = { async *stream() { yield { type: 'delta', text: `第${++n}版` }; yield { type: 'done' }; }, async complete() { return { text: '' }; } };
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '你好' })) { /* 吃完 */ }
  assert.equal(svc.detail(chat.id).messages.length, 2);

  const events = [];
  for await (const ev of svc.regenerate({ chatId: chat.id })) events.push(ev);
  const detail = svc.detail(chat.id);
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[1].body, '第2版');
  assert.ok(events.some((e) => e.type === 'rolled-back'));
  assert.ok(events.some((e) => e.type === 'delta'));
});

await check('重生成带上原始用户消息作为输入，不重复落用户消息', async () => {
  const provider = fixedProvider('新回复');
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '今天开门吗' })) { /* 吃完 */ }
  for await (const _ of svc.regenerate({ chatId: chat.id })) { /* 吃完 */ }

  const msgs = svc.detail(chat.id).messages;
  assert.equal(msgs.filter((m) => m.role === 'user').length, 1);
  assert.equal(msgs.at(-1).body, '新回复');
  const lastCall = provider.calls.at(-1);
  assert.equal(lastCall.messages.at(-1).content, '今天开门吗');
});

await check('重生成指定中间那条：它和之后的都被删掉', async () => {
  const provider = fixedProvider('重写');
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '第一轮' })) { /* 吃完 */ }
  for await (const _ of svc.send({ chatId: chat.id, input: '第二轮' })) { /* 吃完 */ }
  const before = svc.detail(chat.id).messages;
  assert.equal(before.length, 4);

  const firstAssistant = before.find((m) => m.role === 'assistant');
  for await (const _ of svc.regenerate({ chatId: chat.id, messageId: firstAssistant.id })) { /* 吃完 */ }
  const after = svc.detail(chat.id).messages;
  assert.equal(after.length, 2, '只剩第一条用户话 + 新回复');
  assert.equal(after[0].body, '第一轮');
  assert.equal(after[1].body, '重写');
});

await check('没有助手消息时重生成报 400', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  await assert.rejects(async () => {
    for await (const _ of svc.regenerate({ chatId: chat.id })) { /* 不该有 */ }
  }, (err) => err.status === 400);
});

await check('对用户消息重生成报 400', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '你好' })) { /* 吃完 */ }
  const userMsg = svc.detail(chat.id).messages[0];
  await assert.rejects(async () => {
    for await (const _ of svc.regenerate({ chatId: chat.id, messageId: userMsg.id })) { /* 不该有 */ }
  }, (err) => err.status === 400);
});

await check('重生成后状态回滚（不残留已删那一轮的好感度）', async () => {
  const echoProvider = { stream: echo.streamChat, complete: echo.complete };
  const svc = new ChatService({ library, dataDir, provider: echoProvider });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '第一轮' })) { /* 吃完 */ }
  const afterFirst = svc.detail(chat.id).state;
  for await (const _ of svc.send({ chatId: chat.id, input: '第二轮' })) { /* 吃完 */ }
  const afterSecond = svc.detail(chat.id).state;
  assert.ok(afterSecond.AFF_A > afterFirst.AFF_A, `第二轮好感度应上升（${afterFirst.AFF_A} → ${afterSecond.AFF_A}）`);

  for await (const _ of svc.regenerate({ chatId: chat.id })) { /* 吃完 */ }
  const detail = svc.detail(chat.id);
  assert.equal(detail.messages.length, 4, '两轮各自保留：用户话 + 新回复');
  assert.equal(detail.messages.at(-1).role, 'assistant');
  assert.equal(detail.state.AFF_A, afterSecond.AFF_A, '状态按剩余消息重放后再加一轮，回到同一个值');
});

// ---------------------------------------------------------------------------
// 2. 续写
// ---------------------------------------------------------------------------
section('2 续写');

await check('续写拼进同一条消息，不新增消息', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('前半句。', { extra: '后半句。' }) });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '说点什么' })) { /* 吃完 */ }
  const before = svc.detail(chat.id).messages;
  assert.equal(before.length, 2);

  // 换成只吐后半句的 provider
  svc._provider = fixedProvider('接着写。');
  const events = [];
  for await (const ev of svc.continueReply({ chatId: chat.id })) events.push(ev);

  const after = svc.detail(chat.id).messages;
  assert.equal(after.length, 2, '消息数不变');
  assert.equal(after[1].id, before[1].id);
  assert.equal(after[1].body, `${before[1].body}接着写。`);
  assert.equal(after[1].meta.continued, true);
  assert.ok(events.some((e) => e.type === 'delta'));
});

await check('续写请求以助手消息结尾（prefill），且不注入状态协议', async () => {
  const provider = fixedProvider('续');
  const svc = new ChatService({ library, dataDir, provider });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '你好' })) { /* 吃完 */ }
  for await (const _ of svc.continueReply({ chatId: chat.id })) { /* 吃完 */ }
  const call = provider.calls.at(-1);
  assert.equal(call.messages.at(-1).role, 'assistant');
  assert.ok(!call.messages.some((m) => m.role === 'system' && m.content.includes('```state')));
});

await check('最后一条不是助手消息时续写报 400', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  await assert.rejects(async () => {
    for await (const _ of svc.continueReply({ chatId: chat.id })) { /* 不该有 */ }
  }, (err) => err.status === 400);
});

// ---------------------------------------------------------------------------
// 3. 编辑 / 删除消息
// ---------------------------------------------------------------------------
section('3 编辑与删除');

await check('编辑正文并重建检索索引', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('旧内容') });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '你好' })) { /* 吃完 */ }
  const msg = svc.detail(chat.id).messages.at(-1);

  const updated = svc.editMessage(chat.id, msg.id, '钟楼在凌晨三点敲了十三下');
  assert.equal(updated.body, '钟楼在凌晨三点敲了十三下');
  assert.ok(search.searchMessages(store.db, '钟楼', { chatId: chat.id }).length > 0, '新内容可检索');
  assert.equal(search.searchMessages(store.db, '旧内容', { chatId: chat.id }).length, 0, '旧内容不再命中');
});

await check('编辑空正文被拒绝', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('x') });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '你好' })) { /* 吃完 */ }
  const msg = svc.detail(chat.id).messages.at(-1);
  assert.throws(() => svc.editMessage(chat.id, msg.id, '   '), (err) => err.status === 400);
});

await check('删除一条消息', async () => {
  const svc = new ChatService({ library, dataDir, provider: fixedProvider('回复') });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '你好' })) { /* 吃完 */ }
  const msg = svc.detail(chat.id).messages[0];
  assert.equal(svc.deleteMessage(chat.id, msg.id), true);
  assert.equal(svc.detail(chat.id).messages.length, 1);
  assert.equal(svc.deleteMessage(chat.id, 999999), false);
});

// ---------------------------------------------------------------------------
// 4. HTTP
// ---------------------------------------------------------------------------
section('4 HTTP');

const svc = new ChatService({ library, dataDir, provider: fixedProvider('HTTP 回复') });
let running = null;

await check('起服务', async () => {
  running = await start({ port: 0, library, chatService: svc });
  assert.ok(running.port > 0);
});
const base = () => running.url;

async function sseEvents(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const raw = await res.text();
  return raw.split('\n\n')
    .map((chunk) => {
      const type = /event: (.+)/.exec(chunk)?.[1];
      const data = /data: (.+)/.exec(chunk)?.[1];
      if (!type || !data) return null;
      try { return { type, data: JSON.parse(data) }; } catch { return null; }
    })
    .filter(Boolean);
}

await check('HTTP 重生成走 SSE', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const res = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '你好' }),
  });
  await res.text();

  const events = await sseEvents(`${base()}/api/chats/${chat.id}/regenerate`);
  assert.ok(events.some((e) => e.type === 'rolled-back'));
  assert.ok(events.some((e) => e.type === 'message'));
  const detail = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[1].body, 'HTTP 回复');
});

await check('HTTP 续写走 SSE 且不新增消息', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const res = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '你好' }),
  });
  await res.text();
  const events = await sseEvents(`${base()}/api/chats/${chat.id}/continue`);
  assert.ok(events.some((e) => e.type === 'message'));
  const detail = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  assert.equal(detail.messages.length, 2);
  assert.ok(detail.messages[1].body.length > 'HTTP 回复'.length);
});

await check('HTTP 没有助手消息时重生成 400', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const r = await fetch(`${base()}/api/chats/${chat.id}/regenerate`, { method: 'POST' });
  assert.equal(r.status, 400);
});

await check('HTTP PATCH / DELETE 单条消息', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const res = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '你好' }),
  });
  await res.text();
  const detail = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  const msg = detail.messages.at(-1);

  const patched = await (await fetch(`${base()}/api/chats/${chat.id}/messages/${msg.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: '改过的正文' }),
  })).json();
  assert.equal(patched.body, '改过的正文');

  const del = await fetch(`${base()}/api/chats/${chat.id}/messages/${msg.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await (await fetch(`${base()}/api/chats/${chat.id}`)).json()).messages.length, 1);
});

await check('提示词检查器带全文', async () => {
  const chat = (await (await fetch(`${base()}/api/chats`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json());
  const r = await fetch(`${base()}/api/chats/${chat.id}/prompt?text=1`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '店里有别人吗？' }),
  });
  const j = await r.json();
  assert.equal(j.withText, true);
  const withText = j.segments.filter((s) => s.text && s.text.length > 0);
  assert.ok(withText.length >= 3, `带文本的段：${withText.map((s) => s.key)}`);
  assert.ok(withText.some((s) => s.key === 'character' && s.text.includes('旧书店')));
});

await check('关服务', async () => {
  running.server.closeAllConnections?.();
  await new Promise((r) => running.server.close(r));
});

// ---------------------------------------------------------------------------
// 汇总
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
try { store.close(); } catch { /* 已关 */ }
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* win 句柄 */ }
