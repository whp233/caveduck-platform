// M3 验收：状态栏 —— 协议生成 / 解析 / 合并校验 / 渲染 / 与对话服务打通。
//
// 跑法：node tests/m3.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  widgetSpec, splitState, mergeState, renderWidget, buildStateProtocol,
  buildExtractMessages, parseExtractResult, stateSummary,
} from '../src/core/state.js';
import { blankCard } from '../src/core/card.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { start } from '../src/server/app.js';
import * as fakeModule from '../src/providers/fake.js';

// ChatService 要的是 { stream, complete } 形状，模块名导出得包一层
const fake = { stream: fakeModule.streamChat, complete: fakeModule.complete };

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m3-'));
console.log(`M3 状态栏验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------
const WIDGET = {
  id: 42,
  enabled: true,
  template: '<div class="bar"><span>{{DATE}}</span><span>{{TIME}}</span>'
    + '<em>{{txt_schedule}}</em><b>{{AFF_A}}</b><i>{{MISSING}}</i></div>',
  labels: { txt_schedule: '时间表' },
  entry_labels: { AFF_A: '艾莉莎好感' },
  text_vars: ['txt_schedule'],
  state_vars: ['DATE', 'TIME', 'SCH1', 'MEMO', 'AFF_A'],
  var_doc: { TIME: 'HH:MM，只前进', AFF_A: '0-100 整数' },
};

function cardWithWidget() {
  const card = blankCard('艾莉莎');
  Object.assign(card.data, {
    description: '旧书店的店主。',
    first_mes: '「伞放门口就好。」',
    // 深拷贝：下面几个测试会改 widget 字段，共享引用会互相污染
    extensions: { widget: structuredClone(WIDGET) },
  });
  return card;
}

/** 只吐正文、不吐状态块的 provider（用来测补抽）。 */
function providerExtracting(extractJson) {
  return {
    async *stream() {
      yield { type: 'delta', text: '正文写完了。' };
      yield { type: 'done' };
    },
    async complete() {
      return { text: typeof extractJson === 'string' ? extractJson : JSON.stringify(extractJson) };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. widget 规格
// ---------------------------------------------------------------------------
section('1 widget 规格');

await check('从卡里取出模板 / 标签 / 字段表', () => {
  const spec = widgetSpec(cardWithWidget());
  assert.equal(spec.id, 42);
  assert.match(spec.template, /\{\{DATE\}\}/);
  assert.deepEqual(spec.stateVars, ['DATE', 'TIME', 'SCH1', 'MEMO', 'AFF_A']);
  assert.equal(spec.labels.txt_schedule, '时间表');
  assert.equal(spec.varDoc.TIME, 'HH:MM，只前进');
});

await check('没有 widget / enabled=false → null', () => {
  assert.equal(widgetSpec(blankCard('x')), null);
  const off = cardWithWidget();
  off.data.extensions.widget.enabled = false;
  assert.equal(widgetSpec(off), null);
});

await check('没有 state_vars 时退回 entry_names', () => {
  const card = cardWithWidget();
  delete card.data.extensions.widget.state_vars;
  card.data.extensions.widget.entry_names = ['TIME'];
  assert.deepEqual(widgetSpec(card).stateVars, ['TIME']);
});

// ---------------------------------------------------------------------------
// 2. 解析
// ---------------------------------------------------------------------------
section('2 解析');

await check('标准 ```state 块被剥掉', () => {
  const raw = '她把书推到一边。\n\n```state\n{"TIME":"22:35","AFF_A":12}\n```';
  const r = splitState(raw);
  assert.equal(r.body, '她把书推到一边。');
  assert.deepEqual(r.patch, { TIME: '22:35', AFF_A: 12 });
  assert.equal(r.found, true);
});

await check('```json / 无语言标记的块也认', () => {
  assert.equal(splitState('甲\n```json\n{"TIME":"21:00"}\n```').found, true);
  assert.equal(splitState('乙\n```\n{"TIME":"21:00"}\n```').found, true);
});

await check('多个状态块合并', () => {
  const r = splitState('x\n```state\n{"A":1}\n```\n中间\n```state\n{"B":2}\n```');
  assert.deepEqual(r.patch, { A: 1, B: 2 });
  assert.equal(r.found, true);
  assert.equal(r.body, 'x\n\n中间');
});

await check('非法 JSON 记错误但不吞正文', () => {
  const r = splitState('正文\n```state\n{TIME: 22:35}\n```');
  assert.equal(r.found, false);
  assert.equal(r.errors.length, 1);
  assert.match(r.body, /正文/);
});

await check('被截断的未闭合块也能捞', () => {
  const r = splitState('正文\n```state\n{"TIME":"22:35"');
  assert.equal(r.found, true);
  assert.deepEqual(r.patch, { TIME: '22:35' });
  assert.equal(r.body, '正文');
});

await check('没有状态块时正文原样（只压空行）', () => {
  const r = splitState('第一段\n\n\n\n第二段');
  assert.equal(r.found, false);
  assert.equal(r.body, '第一段\n\n第二段');
});

// ---------------------------------------------------------------------------
// 3. 合并校验
// ---------------------------------------------------------------------------
section('3 合并校验');

const spec = widgetSpec(cardWithWidget());

await check('合法字段被应用', () => {
  const m = mergeState({ TIME: '21:00' }, { TIME: '21:30', MEMO: '去钟楼' }, spec);
  assert.equal(m.state.TIME, '21:30');
  assert.equal(m.state.MEMO, '去钟楼');
  assert.deepEqual(Object.keys(m.applied).sort(), ['MEMO', 'TIME']);
});

await check('字段表外的键被丢弃', () => {
  const m = mergeState({}, { HACK: 'x', TIME: '08:00' }, spec);
  assert.equal(m.state.HACK, undefined);
  assert.equal(m.dropped[0].key, 'HACK');
});

await check('txt_* 模型不能覆写', () => {
  const m = mergeState({}, { txt_schedule: '我改的' }, spec);
  assert.equal(m.state.txt_schedule, undefined);
  assert.match(m.dropped[0].reason, /作者文案/);
});

await check('AFF 0–100 且单轮最多 ±5', () => {
  assert.equal(mergeState({ AFF_A: 40 }, { AFF_A: 43 }, spec).state.AFF_A, 43);
  const jump = mergeState({ AFF_A: 40 }, { AFF_A: 90 }, spec);
  assert.equal(jump.state.AFF_A, 45);
  assert.match(jump.warnings[0], /单轮变化/);
  assert.equal(mergeState({ AFF_A: 40 }, { AFF_A: -20 }, spec).state.AFF_A, 35);  // 40 - 5
});

await check('数值字符串被转成数字', () => {
  const m = mergeState({ AFF_A: 10 }, { AFF_A: '12' }, spec);
  assert.equal(m.state.AFF_A, 12);
  assert.equal(typeof m.state.AFF_A, 'number');
});

await check('TIME 不能回退', () => {
  const m = mergeState({ TIME: '22:00' }, { TIME: '21:30' }, spec);
  assert.equal(m.state.TIME, '22:00');
  assert.match(m.dropped[0].reason, /时间不能回退/);
});

await check('换天（DATE 变了）允许 TIME 变小', () => {
  const m = mergeState({ DATE: '11月3日', TIME: '22:00' }, { DATE: '11月4日', TIME: '06:10' }, spec);
  assert.equal(m.state.TIME, '06:10');
  assert.equal(m.state.DATE, '11月4日');
});

await check('非法 TIME 被丢弃并补零', () => {
  assert.equal(mergeState({}, { TIME: '9:05' }, spec).state.TIME, '09:05');
  const bad = mergeState({ TIME: '10:00' }, { TIME: '25:99' }, spec);
  assert.equal(bad.state.TIME, '10:00');
  assert.match(bad.dropped[0].reason, /HH:MM/);
});

await check('超长字符串截断并警告', () => {
  const m = mergeState({}, { MEMO: '很长'.repeat(200) }, spec);
  assert.equal(m.state.MEMO.length, 200);
  assert.match(m.warnings[0], /截断/);
});

await check('null / 对象 / 空串都丢掉', () => {
  const m = mergeState({}, { TIME: null, MEMO: { a: 1 }, SCH1: '   ' }, spec);
  assert.equal(Object.keys(m.applied).length, 0);
  assert.equal(m.dropped.length, 3);
});

await check('没有 spec 时接受任意键（但 txt_* 仍然拦）', () => {
  const m = mergeState({}, { ANY: 'x', txt_a: 'y' }, null);
  assert.equal(m.state.ANY, 'x');
  assert.equal(m.state.txt_a, undefined);
});

// ---------------------------------------------------------------------------
// 4. 渲染 / 协议
// ---------------------------------------------------------------------------
section('4 渲染与协议');

await check('模板变量替换，txt_* 取标签', () => {
  const html = renderWidget(spec, { DATE: '11月4日', TIME: '22:35', AFF_A: 12 });
  assert.match(html, /11月4日/);
  assert.match(html, /22:35/);
  assert.match(html, /<em>时间表<\/em>/);
  assert.match(html, /<b>12<\/b>/);
  assert.match(html, /<i><\/i>/);                   // 缺值是空串，不留 {{}}
  assert.doesNotMatch(html, /\{\{/);
});

await check('模型塞进来的 HTML 被转义', () => {
  const html = renderWidget(spec, { DATE: '<img src=x onerror=alert(1)>', TIME: '10:00' });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
});

await check('模板里的标签不能被模型值覆盖', () => {
  const html = renderWidget(spec, { DATE: 'D', TIME: '10:00', txt_schedule: '伪造' });
  assert.match(html, /<em>时间表<\/em>/);
  assert.doesNotMatch(html, /伪造/);
});

await check('没有 widget → 渲染空串', () => {
  assert.equal(renderWidget(null, { A: 1 }), '');
  assert.equal(renderWidget({}, {}), '');
});

await check('协议带字段表与当前状态', () => {
  const text = buildStateProtocol(spec, { TIME: '22:35', AFF_A: 12 });
  assert.match(text, /```state/);
  assert.match(text, /- TIME：HH:MM，只前进/);
  assert.match(text, /当前状态（上一轮的取值）：\{"TIME":"22:35","AFF_A":12\}/);
  assert.match(text, /AFF_\* \/ REL_\* 是 0–100/);
});

await check('没有 widget → 协议为空串', () => {
  assert.equal(buildStateProtocol(null, {}), '');
});

await check('stateSummary 只列有值的字段', () => {
  const list = stateSummary(spec, { TIME: '22:35', AFF_A: 12, SCH1: '' });
  assert.deepEqual(list.map((x) => x.key), ['TIME', 'AFF_A']);
  assert.equal(list[1].label, '艾莉莎好感');       // entry_labels 优先
});

await check('补抽解析能吃裸 JSON / 代码块 / 夹带废话', () => {
  assert.deepEqual(parseExtractResult('{"TIME":"21:10"}'), { TIME: '21:10' });
  assert.deepEqual(parseExtractResult('```json\n{"TIME":"21:10"}\n```'), { TIME: '21:10' });
  assert.deepEqual(parseExtractResult('好的，结果如下：{"TIME":"21:10"} 以上。'), { TIME: '21:10' });
  assert.equal(parseExtractResult('没有 JSON'), null);
});

await check('补抽提示词里带上了字段表与当前状态', () => {
  const msgs = buildExtractMessages(spec, '正文内容', { TIME: '20:00' });
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].content, /DATE, TIME, SCH1, MEMO, AFF_A/);
  assert.match(msgs[0].content, /"TIME":"20:00"/);
  assert.equal(msgs[1].content, '正文内容');
});

// ---------------------------------------------------------------------------
// 5. 与对话服务打通
// ---------------------------------------------------------------------------
section('5 对话服务');

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const character = library.create({ name: '艾莉莎', card: cardWithWidget() });

await check('提示词里带上了状态协议', () => {
  const svc = new ChatService({ library, dataDir, provider: fake });
  const chat = svc.createChat({ characterId: character.id });
  const { prompt } = svc.prepare(chat.id, '我推门进去。');
  assert.match(prompt.postHistory, /```state/);
  assert.match(prompt.postHistory, /当前状态/);
  assert.equal(prompt.messages.at(-2).role, 'system');
});

await check('模型吐出状态块：正文与状态分开存', async () => {
  const svc = new ChatService({ library, dataDir, provider: fake });
  const chat = svc.createChat({ characterId: character.id });
  const events = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '我推门进去。' })) events.push(ev);

  const stateEv = events.find((e) => e.type === 'state');
  assert.ok(stateEv, '应有 state 事件');
  assert.equal(stateEv.found, true);
  assert.equal(stateEv.extracted, false);

  const detail = svc.detail(chat.id);
  const last = detail.messages.at(-1);
  assert.doesNotMatch(last.body, /```state[ \t]*\r?\n\s*\{/, '正文里不该残留状态块（假模型的说明文字里出现这个词不算）');
  assert.match(last.raw, /```state/, 'raw 里保留原样');
  assert.ok(detail.state.TIME, '状态已合并进会话');
  assert.equal(detail.state.AFF_A, 2);
  assert.equal(last.meta.stateFound, true);
  assert.equal(last.statePatch.TIME, detail.state.TIME);
});

await check('第二轮把当前状态带进协议', async () => {
  const svc = new ChatService({ library, dataDir, provider: fake });
  const chat = svc.createChat({ characterId: character.id });
  for await (const _ of svc.send({ chatId: chat.id, input: '第一轮' })) { /* 吃完 */ }
  const first = svc.detail(chat.id).state;
  const { prompt } = svc.prepare(chat.id, '第二轮');
  assert.match(prompt.postHistory, new RegExp(JSON.stringify(first.TIME).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  for await (const _ of svc.send({ chatId: chat.id, input: '第二轮' })) { /* 吃完 */ }
  const second = svc.detail(chat.id).state;
  assert.equal(second.AFF_A, first.AFF_A + 2);
});

await check('漏写状态块时自动补抽', async () => {
  const svc = new ChatService({
    library, dataDir, provider: providerExtracting({ TIME: '23:50', MEMO: '补抽来的' }),
  });
  const chat = svc.createChat({ characterId: character.id });
  const events = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '我坐下。' })) events.push(ev);
  const stateEv = events.find((e) => e.type === 'state');
  assert.equal(stateEv.found, true);
  assert.equal(stateEv.extracted, true);
  const detail = svc.detail(chat.id);
  assert.equal(detail.state.TIME, '23:50');
  assert.equal(detail.messages.at(-1).meta.stateExtracted, true);
});

await check('补抽结果非法时不写坏状态', async () => {
  const svc = new ChatService({ library, dataDir, provider: providerExtracting('没法抽') });
  const chat = svc.createChat({ characterId: character.id });
  const events = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '我坐下。' })) events.push(ev);
  const stateEv = events.find((e) => e.type === 'state');
  assert.equal(stateEv.found, false);
  assert.deepEqual(stateEv.applied, {});
  assert.equal(svc.detail(chat.id).state.TIME, undefined);
});

await check('没有 widget 的卡不发协议、不解析状态', async () => {
  const plain = library.create({ name: '路人', card: blankCard('路人') });
  const svc = new ChatService({ library, dataDir, provider: fake });
  const chat = svc.createChat({ characterId: plain.id });
  const { prompt } = svc.prepare(chat.id, '你好');
  assert.equal(prompt.postHistory, '');
  const events = [];
  for await (const ev of svc.send({ chatId: chat.id, input: '你好' })) events.push(ev);
  assert.equal(events.find((e) => e.type === 'state'), undefined);
});

// ---------------------------------------------------------------------------
// 6. HTTP
// ---------------------------------------------------------------------------
section('6 HTTP');

const svc = new ChatService({ library, dataDir, provider: fake });
let running = null;

await check('起服务', async () => {
  running = await start({ port: 0, library, chatService: svc });
  assert.ok(running.port > 0);
});

const base = () => running.url;

await check('会话详情带 widget 模板与状态', async () => {
  const chat = await (await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: character.id }),
  })).json();
  assert.ok(chat.widget.template.includes('{{DATE}}'));

  const res = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '我推门进去。' }),
  });
  const raw = await res.text();
  assert.match(raw, /event: state/);

  const detail = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  assert.ok(detail.state.TIME);
  assert.ok(detail.stateSummary.some((x) => x.key === 'TIME'));
  assert.doesNotMatch(detail.messages.at(-1).body, /```state[ \t]*\r?\n\s*\{/);
});

await check('关服务', async () => {
  running.server.closeAllConnections?.();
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
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* windows 句柄 */ }
