// M13 验收：宏替换 + 卡级 post_history_instructions + 正则改写 + 聊天记录导入导出。
//
// 对应 docs/13-tavo-parity.md 里的 P0 缺口。
// 跑法：node tests/m13.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openStore } from '../src/store/index.js';
import * as messages from '../src/store/messages.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { buildPrompt, PRIORITY } from '../src/core/prompt.js';
import { applyMacros, applyMacrosDeep, macroValues } from '../src/core/macros.js';
import {
  normalizeRegexRules, normalizeRegexRule, applyRegexRules, serializeRegexRules,
} from '../src/core/regex.js';
import {
  exportChatJsonl, parseChatJsonl, importChatJsonl, HEADER_TYPE,
} from '../src/service/chatIO.js';
import { normalizeSettingsPatch, loadSettings, saveSettings } from '../src/service/settings.js';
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m13-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
console.log(`M13 验收 · Node ${process.version}`);

const FIXED_NOW = new Date(2026, 10, 28, 16, 5).getTime();   // 2026-11-28 16:05 本地时间
const CTX = {
  char: { name: '爱丽丝', description: '守塔人', personality: '冷静', scenario: '钟楼' },
  user: { name: '小兰', persona: { description: '见习修女', appearance: '黑发' } },
  input: '我把钥匙递给她。',
  lastMessage: '上一句',
  now: FIXED_NOW,
};

// ---------------------------------------------------------------------------
section('1 宏替换');
// ---------------------------------------------------------------------------

await check('{{char}} / {{user}} / 卡字段都替换', () => {
  assert.equal(applyMacros('{{char}} 对 {{user}} 说', CTX), '爱丽丝 对 小兰 说');
  assert.equal(applyMacros('{{description}} / {{personality}} / {{scenario}}', CTX), '守塔人 / 冷静 / 钟楼');
  assert.equal(applyMacros('{{persona}}', CTX).includes('见习修女'), true);
});

await check('大小写、空格、别名都认', () => {
  assert.equal(applyMacros('{{ CHAR }}', CTX), '爱丽丝');
  assert.equal(applyMacros('{{UserName}}', CTX), '小兰');
  assert.equal(applyMacros('{{charname}}', CTX), '爱丽丝');
});

await check('时间/日期宏走传入的 now', () => {
  assert.equal(applyMacros('{{time}}', CTX), '16:05');
  assert.equal(applyMacros('{{date}}', CTX), '2026-11-28');
  assert.equal(applyMacros('{{weekday}}', CTX), '星期六');
  assert.equal(applyMacros('{{isodate}}', CTX), '2026-11-28');
});

await check('未知宏原样保留，不吞占位符', () => {
  assert.equal(applyMacros('{{unknown_macro}}', CTX), '{{unknown_macro}}');
  assert.equal(applyMacros('{{}}', CTX), '{{}}');
});

await check('applyMacrosDeep 处理嵌套对象/数组', () => {
  const out = applyMacrosDeep({ a: ['{{char}}', { b: '{{user}}' }], n: 3 }, CTX);
  assert.deepEqual(out, { a: ['爱丽丝', { b: '小兰' }], n: 3 });
});

await check('macroValues 不泄漏内部标记', () => {
  const v = macroValues(CTX);
  assert.equal(v.__values, undefined);
  assert.equal(v.char, '爱丽丝');
});

// ---------------------------------------------------------------------------
section('2 正则改写');
// ---------------------------------------------------------------------------

await check('一行式规则解析 + 自动补 g', () => {
  const [r] = normalizeRegexRules(['\\*([^*]+)\\* => $1']);
  assert.equal(r.find, '\\*([^*]+)\\*');
  assert.equal(r.replace, '$1');
  assert.ok(r.flags.includes('g'));
  assert.equal(r.applyTo, 'both');
});

await check('对象规则：非法标志被过滤、非法 phase 归 both', () => {
  const r = normalizeRegexRule({ find: 'a', replace: 'b', flags: 'GXZ', applyTo: 'weird' });
  assert.equal(r.flags, 'g');
  assert.equal(r.applyTo, 'both');
  assert.equal(r.enabled, true);
  assert.equal(normalizeRegexRule({ replace: 'x' }), null);
});

await check('applyRegexRules 按 phase 过滤，单条写错不影响其它', () => {
  const rules = normalizeRegexRules([
    { find: '\\[', replace: '', applyTo: 'prompt' },       // 非法正则
    { find: '喵', replace: '呜', applyTo: 'display' },
    { find: '好', replace: '坏', applyTo: 'prompt' },
  ]);
  assert.equal(applyRegexRules('喵喵好', rules, 'prompt'), '喵喵坏');
  assert.equal(applyRegexRules('喵喵好', rules, 'display'), '呜呜好');
});

await check('serializeRegexRules 丢掉编译不过的规则', () => {
  const out = serializeRegexRules([{ find: '[', replace: '' }, { find: 'ok', replace: 'x' }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].find, 'ok');
});

// ---------------------------------------------------------------------------
section('3 提示词集成：宏 / post_history / 正则');
// ---------------------------------------------------------------------------

const card = {
  spec: 'chara_card_v3',
  spec_version: '3.0',
  data: {
    name: '爱丽丝',
    description: '{{char}} 是守塔人，{{user}} 的同伴。',
    personality: '冷静',
    scenario: '钟楼',
    first_mes: '你来了。',
    mes_example: '',
    system_prompt: '',
    post_history_instructions: '记住：{{char}} 从不主动道歉。',
    alternate_greetings: ['{{char}} 抬头看了你一眼。'],
  },
};

await check('卡字段与输入都过宏', () => {
  const p = buildPrompt({ card, input: '{{char}}，你听见了吗？' }, { macros: CTX, budget: 12000 });
  assert.ok(p.system.includes('爱丽丝 是守塔人，小兰 的同伴。'));
  assert.ok(p.input.includes('爱丽丝，你听见了吗？'));
  assert.ok(!p.system.includes('{{char}}'));
});

await check('post_history_instructions 拼在状态协议之后', () => {
  const p = buildPrompt({ card, input: '嗯', stateProtocol: '```state\n{}\n```' }, { macros: CTX });
  assert.ok(p.postHistory.includes('```state'));
  assert.ok(p.postHistory.includes('记住：爱丽丝 从不主动道歉。'));
  assert.ok(p.postHistory.indexOf('```state') < p.postHistory.indexOf('记住'));
});

await check('正则 prompt 阶段改写历史（display 规则不动历史）', () => {
  const rules = normalizeRegexRules([
    { find: '\\*([^*]+)\\*', replace: '$1', applyTo: 'prompt' },
    { find: '你', replace: '您', applyTo: 'display' },
  ]);
  const p = buildPrompt({
    card, input: '好',
    history: [{ role: 'assistant', content: '*笑* 你好' }],
  }, { macros: CTX, regexRules: rules });
  assert.equal(p.history[0].content.trim(), '笑 你好');
  assert.ok(!p.system.includes('您'));
});

await check('retrieval 优先级高于 history（召回不会被历史挤掉）', () => {
  assert.ok(PRIORITY.retrieval > PRIORITY.history);
});

// ---------------------------------------------------------------------------
section('4 设置：regexRules 落盘');
// ---------------------------------------------------------------------------

await check('normalizeSettingsPatch 接受字符串数组并归一', () => {
  const out = normalizeSettingsPatch({ regexRules: ['a => b', { find: 'c', replace: 'd' }] });
  assert.equal(out.regexRules.length, 2);
  assert.equal(out.regexRules[0].find, 'a');
  assert.equal(out.regexRules[1].replace, 'd');
});

await check('save/load 后规则还在', () => {
  const dir = path.join(tmpRoot, 'settings');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings({ dataDir: dir }, { regexRules: [{ find: '喵', replace: '呜', applyTo: 'prompt' }] });
  const loaded = loadSettings({ dataDir: dir });
  assert.equal(loaded.regexRules.length, 1);
  assert.equal(loaded.regexRules[0].replace, '呜');
});

// ---------------------------------------------------------------------------
section('5 聊天记录导入导出');
// ---------------------------------------------------------------------------

const store = openStore({ file: path.join(dataDir, 'platform.db') });
const db = store.db;
const lib = new Library({ store, dataDir });
const char = lib.create({ name: '爱丽丝', card });
const svc = new ChatService({ library: lib, dataDir, demo: true });
const chat = svc.createChat({ characterId: char.id, title: '导出测试' });
messages.appendMessage(db, { chatId: chat.id, role: 'user', body: '第一句', createdAt: Date.parse('2026-11-01T10:00:00Z') });
messages.appendMessage(db, {
  chatId: chat.id, role: 'assistant', body: '第一答', raw: '第一答```state\n{"TIME":"10:05"}\n```',
  statePatch: { TIME: '10:05' }, createdAt: Date.parse('2026-11-01T10:00:05Z'),
});

await check('导出：首行是头，后面每条都带 mes 与 body', () => {
  const text = exportChatJsonl({ db, chatId: chat.id, characterName: '爱丽丝', userName: '小兰' });
  const lines = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0]._type, HEADER_TYPE);
  assert.equal(lines[0].characterName, '爱丽丝');
  assert.equal(lines.length, 3);
  assert.equal(lines[1].mes, '第一句');
  assert.equal(lines[1].body, '第一句');
  assert.equal(lines[2].is_user, false);
  assert.deepEqual(lines[2].statePatch, { TIME: '10:05' });
  assert.equal(lines[2].send_date, '2026-11-01T10:00:05.000Z');
});

await check('解析：本平台 JSONL 往返一致', () => {
  const text = exportChatJsonl({ db, chatId: chat.id, characterName: '爱丽丝' });
  const parsed = parseChatJsonl(text);
  assert.equal(parsed.header.title, '导出测试');
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].role, 'user');
  assert.equal(parsed.messages[1].statePatch.TIME, '10:05');
  assert.equal(parsed.skipped, 0);
});

await check('解析：SillyTavern JSONL（is_user / mes / send_date）', () => {
  const st = [
    '{"user_name":"小兰","character_name":"爱丽丝"}',
    '{"name":"小兰","is_user":true,"mes":"你好","send_date":"November 5, 2025 8:05pm"}',
    '{"name":"爱丽丝","is_user":false,"mes":"你来了","send_date":"November 5, 2025 8:05pm"}',
  ].join('\n');
  const parsed = parseChatJsonl(st);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].role, 'user');
  assert.equal(parsed.messages[1].role, 'assistant');
  assert.ok(parsed.messages[0].createdAt > 0);
  assert.equal(parsed.skipped, 1);   // 第一行不是消息，没有 mes/body
});

await check('导入到新会话：条数、正文、状态补丁都对', () => {
  const text = exportChatJsonl({ db, chatId: chat.id, characterName: '爱丽丝' });
  const target = svc.createChat({ characterId: char.id, title: '导入目标' });
  const out = importChatJsonl({ db, chatId: target.id, text });
  assert.equal(out.imported, 2);
  const rows = messages.listMessages(db, target.id, { limit: 10 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].body, '第一句');
  assert.deepEqual(rows[1].state_patch, { TIME: '10:05' });
  assert.equal(store.chats.getChat(target.id).summary, '');
});

await check('空内容报 400，不建半截会话', () => {
  assert.throws(() => importChatJsonl({ db, chatId: chat.id, text: 'not json\n' }), /没有可导入的消息/);
});

// ---------------------------------------------------------------------------
section('6 HTTP：导出 / 导入');
// ---------------------------------------------------------------------------

const server = createServer({ library: lib });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

await check('GET /api/chats/:id/export 返回 ndjson 附件', async () => {
  const r = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/export`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /ndjson/);
  assert.match(r.headers.get('content-disposition'), /attachment/);
  const text = await r.text();
  assert.equal(text.trim().split('\n').length, 3);
});

await check('POST /api/chats/import 建会话并写入消息', async () => {
  const text = exportChatJsonl({ db, chatId: chat.id, characterName: '爱丽丝' });
  const r = await fetch(`${base}/api/chats/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: char.id, title: 'HTTP 导入', data: text }),
  });
  const j = await r.json();
  assert.equal(r.status, 201);
  assert.equal(j.imported, 2);
  assert.equal(j.chat.title, 'HTTP 导入');
  assert.equal(j.chat.messages.length, 2);
});

await check('POST /api/chats/import 缺参数时 400/404', async () => {
  const noChar = await fetch(`${base}/api/chats/import`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: '{}' }),
  });
  assert.equal(noChar.status, 400);
  const noData = await fetch(`${base}/api/chats/import`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ characterId: char.id }),
  });
  assert.equal(noData.status, 400);
  const badChar = await fetch(`${base}/api/chats/import`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ characterId: 'nope', data: '{}' }),
  });
  assert.equal(badChar.status, 404);
});

server.close();
store.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

const failCount = failures.length;
console.log(`\nM13 结果: ${pass} PASS, ${failCount} FAIL`);
if (failCount) {
  for (const f of failures) console.log(`\n[${f.section}] ${f.label}\n${f.err?.stack ?? f.err}`);
  process.exitCode = 1;
}
