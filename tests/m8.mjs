// M8 验收：提卡归纳（Caveduck/Eden/ST/DZMM/文本）+ 世界书激活 + 三旋钮 + 预设向导 + 多开场白 + 平行分支。
//
// 跑法：node tests/m8.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { blankCard } from '../src/core/card.js';
import { writeSections, readSections } from '../src/core/sections.js';
import { matchLorebook, writeCharacterBook } from '../src/core/lorebook.js';
import {
  normalizeKnobs, buildKnobDirectives, DEFAULT_KNOBS,
} from '../src/core/knobs.js';
import {
  detectSourceFormat, parseChatSource, assembleDerivedCard,
} from '../src/core/derive.js';
import {
  listPresets, applyPreset,
} from '../src/core/presets.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { DeriveService } from '../src/service/derive.js';
import { start } from '../src/server/app.js';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m8-'));
console.log(`M8 验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
section('1 世界书关键词激活（character_book + world + Eden User Notes）');
// ---------------------------------------------------------------------------

await check('常驻条目、关键词命中、次级键 AND 逻辑与预算裁剪', () => {
  let card = blankCard('艾莉莎');
  card = writeCharacterBook(card, [
    { name: '常驻总纲', triggerMode: 'always', content: '任何时候都不要提及停电那天。' },
    { name: '阁楼钥匙', keys: ['钥匙', 'ClockTower'], content: '黄铜钥匙对应三楼钟室。', priority: 20 },
    { name: '选择性秘室', keys: ['木门'], secondary_keys: ['暗格'], selective: true, content: '只有同时提到暗格才展开。' },
    { name: '大小写敏感', keys: ['Vault'], case_sensitive: true, content: '精确匹配 Vault。' },
    { name: '禁用条', keys: ['钥匙'], enabled: false, content: '不该出现' },
  ]);
  const world = {
    name: '雾港镇',
    lorebook: {
      entries: [
        { name: '海雾规则', keys: ['起雾', '码头'], content: '十点后码头拉警戒线。', priority: 15 },
      ],
    },
  };

  const r1 = matchLorebook({
    card,
    world,
    history: [{ role: 'user', body: '昨天我们在木门旁边躲雨。' }],
    input: '我摸出口袋里的黄铜钥匙，抬头看码头。',
  });
  const names = r1.hits.map((h) => h.name);
  assert.ok(names.includes('常驻总纲'));
  assert.ok(names.includes('阁楼钥匙'));
  assert.ok(names.includes('海雾规则'));
  assert.ok(!names.includes('禁用条'));
  assert.ok(!names.includes('选择性秘室'), '缺次级键不应触发');

  const r2 = matchLorebook({
    card,
    input: '木门后面其实藏着暗格，旁边写着 Vault。',
  });
  assert.ok(r2.hits.some((h) => h.name === '选择性秘室'));
  assert.ok(r2.hits.some((h) => h.name === '大小写敏感'));

  const r3 = matchLorebook({ card, input: 'vault 小写不该命中' });
  assert.ok(!r3.hits.some((h) => h.name === '大小写敏感'));
});

// ---------------------------------------------------------------------------
section('2 会话三旋钮（对齐 Caveduck 枚举与提示词效应）');
// ---------------------------------------------------------------------------

await check('默认值与别名规范化；非法值拒绝', () => {
  assert.deepEqual(normalizeKnobs({}), {});
  assert.deepEqual(
    normalizeKnobs({ positive_bias_level: 'off', user_impersonation_level: 'limited', context_relay_mode: 'auto' }),
    { positiveBiasLevel: 'default', userImpersonationLevel: 'limited', contextRelayMode: 'auto' },
  );
  let bad = null;
  normalizeKnobs({ positiveBiasLevel: 'ultra' }, { onError: (m) => { bad = m; } });
  assert.ok(bad);
});

await check('默认旋钮不污染基线规则；非默认生成对应指令与接力锚点', () => {
  const def = buildKnobDirectives(DEFAULT_KNOBS, { history: [{ role: 'assistant', body: '她关上门。' }], state: { TIME: '21:10' } });
  assert.equal(def.rulesAppend, '');
  assert.equal(def.postHistoryAppend, '');

  const tuned = buildKnobDirectives(
    { positiveBiasLevel: 'high', userImpersonationLevel: 'limited', contextRelayMode: 'auto' },
    { history: [{ role: 'assistant', body: '她把雨伞靠在门框边，抬手理了理湿透的刘海。' }], state: { TIME: '21:10', AFF_A: 36 } },
  );
  assert.match(tuned.rulesAppend, /互动基调：积极/);
  assert.match(tuned.rulesAppend, /防代演：严格/);
  assert.match(tuned.rulesAppend, /上下文接力/);
  assert.match(tuned.postHistoryAppend, /接力锚点/);
  assert.match(tuned.postHistoryAppend, /21:10/);
  assert.match(tuned.postHistoryAppend, /雨伞靠在门框边/);
});

// ---------------------------------------------------------------------------
section('3 提卡 / 归纳引擎（Caveduck / Eden / ST .jsonl / DZMM / 原文）');
// ---------------------------------------------------------------------------

await check('Caveduck chat-debug JSON 直抽（prompts + rag.lores + examples）', () => {
  const debugJson = {
    character: { name: '林汐', tags: ['悬疑', '便利店'], prologues: ['「欢迎光临。」', '「今夜下暴雨。」'] },
    prompts: {
      world_scenario: '午夜两点依然亮着冷光灯的城郊便利店。',
      char_persona: '24岁夜班店员，冷静少言，暗中记下所有深夜顾客的车牌。',
      secrets: '冷库门后其实通向地下室。',
      user_note: '玩家与她曾在半年前见过一面。',
    },
    rag: {
      lores: [{ name: '冷库守则', keys: ['冷库', '钥匙'], content: '凌晨三点后冷库会自动上锁。' }],
      examples: ['顾客：有热咖啡吗？\n林汐：「第二排左边，自己拿。」'],
    },
  };
  assert.equal(detectSourceFormat(debugJson), 'caveduck-debug');
  const parsed = parseChatSource(debugJson);
  const out = assembleDerivedCard(parsed);
  assert.equal(out.card.data.name, '林汐');
  assert.equal(out.loreCount, 1);
  assert.equal(out.greetingCount, 1);
  assert.match(readSections(out.card).secrets.text, /地下室/);
  assert.match(out.card.data.mes_example, /热咖啡/);
});

await check('DZMM 分层设定文本直抽（含同卡第二 NPC 进世界书）', () => {
  const dzmmText = [
    '《角色卡设定文件》',
    '---',
    '姓名：桃枝儿',
    '身份标签：穿越者·社恐侍女',
    '前世背景：普通大学生',
    '现世身份：洗衣房底层侍女',
    '外貌特征：',
    '- 身高：约160厘米',
    '- 发色：天然银白色长发',
    '性格核心：极度社恐但思维活跃',
    '社交模式：眼神游移，很少主动开口',
    '内心世界：常在心里疯狂吐槽',
    '行为习惯：习惯性低声附和',
    '记忆锚点：对纨绔少爷形象心怀畏惧',
    '当前处境：在府中洗衣房忙碌',
    '特殊状态：刚被撞见',
    '【同卡附带角色（非本卡主角）：芸香】',
    '姓名：芸香',
    '身份标签：洗衣房资深侍女',
    '性格表象：笑面虎，表面温和实际步步紧逼',
  ].join('\n');

  assert.equal(detectSourceFormat(dzmmText), 'dzmm-doc');
  const out = assembleDerivedCard(parseChatSource(dzmmText));
  assert.equal(out.card.data.name, '桃枝儿');
  const sec = readSections(out.card);
  assert.match(sec.basic.identity, /穿越者/);
  assert.match(sec.appearance.text, /银白色长发/);
  assert.match(sec.personality.core, /极度社恐/);
  assert.equal(out.loreCount, 1);
  assert.match(out.card.data.character_book.entries[0].keys.join(','), /芸香/);
});

await check('Eden Chat JSON 保留 always/keyword User Notes', () => {
  const edenJson = {
    work: { title: '沈秋', description: '旧档案室管理员' },
    userNoteGroups: [{
      notes: [
        { title: '常驻注意', triggerMode: 'always', content: '对所有声音保持警惕。' },
        { title: '铁盒', triggerMode: 'keyword', keywords: ['铁盒', '编号'], content: '里面装着 1998 年底片。' },
      ],
    }],
    messages: [
      { role: 'user', content: '我递出介绍信。' },
      { role: 'assistant', content: '「站门口别动。」她隔着柜台审视。' },
    ],
  };
  assert.equal(detectSourceFormat(edenJson), 'eden-chat');
  const out = assembleDerivedCard(parseChatSource(edenJson));
  assert.equal(out.loreCount, 2);
  const entries = out.card.data.character_book.entries;
  assert.equal(entries.find((e) => e.name === '常驻注意').constant, true);
  assert.equal(entries.find((e) => e.name === '铁盒').constant, false);
});

await check('SillyTavern .jsonl 对话记录抽取开场白 swipes 与状态轨迹', () => {
  const stLog = [
    JSON.stringify({ user_name: '旅行者', character_name: '雾铃', chat_metadata: {} }),
    JSON.stringify({ name: '雾铃', is_user: false, mes: '「铃铛响了，你迟到了。」', swipes: ['「铃铛响了，你迟到了。」', '（她靠在窗边看雨。）'] }),
    JSON.stringify({ name: '旅行者', is_user: true, mes: '抱歉，路上起雾了。' }),
    JSON.stringify({ name: '雾铃', is_user: false, mes: '「进来烤火。」\n\n```state\n{"TIME":"21:15","AFF_A":18}\n```' }),
  ].join('\n');
  assert.equal(detectSourceFormat(stLog), 'sillytavern-jsonl');
  const parsed = parseChatSource(stLog);
  assert.equal(parsed.nameHint, '雾铃');
  assert.deepEqual(parsed.alternateGreetings, ['（她靠在窗边看雨。）']);
  assert.equal(parsed.stateTrajectory.length, 1);
  assert.deepEqual(parsed.stateVars, ['TIME', 'AFF_A']);
  const out = assembleDerivedCard(parsed);
  assert.ok(out.card.data.extensions?.widget?.state_vars?.includes('AFF_A'));
});

// ---------------------------------------------------------------------------
section('4 写卡预设与向导');
// ---------------------------------------------------------------------------

await check('预设列表完整，applyPreset 只填空段不覆盖手写', () => {
  const list = listPresets();
  assert.deepEqual(list.map((p) => p.id), ['dzmm', 'caveduck', 'sillytavern']);
  let c = blankCard('白纸');
  c = writeSections(c, { personality: { core: '手写核心' } });
  const filled = applyPreset(c, 'dzmm', { overwrite: false });
  assert.equal(readSections(filled).personality.core, '手写核心');
  assert.ok(readSections(filled).appearance.text.includes('身高'));
  assert.ok(filled.data.character_book.entries.length >= 1);

  const cd = applyPreset(blankCard('小红'), 'caveduck');
  assert.ok(cd.data.extensions.widget.template.includes('{{TIME}}'));
});

// ---------------------------------------------------------------------------
section('5 服务层 + HTTP/SSE + CLI 端到端（demo/--fake，不联网）');
// ---------------------------------------------------------------------------

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const chats = new ChatService({ library, dataDir, demo: true });
const deriveSvc = new DeriveService({ library, dataDir, demo: true });

let running = null;
await check('起本地 HTTP 服务', async () => {
  running = await start({ port: 0, library, chatService: chats, deriveService: deriveSvc, demo: true });
  assert.ok(running.port > 0);
});
const base = () => running.url;

let derivedCharId = null;
await check('HTTP POST /api/characters/derive（preview & save）与 raw-text + fake LLM 归纳', async () => {
  const text = '你：你一直守着这座钟楼？\n守钟人：钟绳断了十七年，总得有人听着风向。\n你：钥匙还在你手里？';
  const rPrev = await fetch(`${base()}/api/characters/derive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, useLlm: 'always', save: false }),
  });
  assert.equal(rPrev.status, 200);
  const jPrev = await rPrev.json();
  assert.equal(jPrev.usedLlm, true);
  assert.equal(jPrev.card.data.name, '守钟人');

  const rSave = await fetch(`${base()}/api/characters/derive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, name: '守钟人阿雾', useLlm: 'always', presetId: 'caveduck', save: true }),
  });
  assert.equal(rSave.status, 201);
  const jSave = await rSave.json();
  derivedCharId = jSave.character.id;
  assert.ok(derivedCharId);
  assert.ok(jSave.character.card.data.extensions?.widget?.template);
});

let wizCharId = null;
await check('HTTP POST /api/characters/wizard 与 editor /book /greetings /preset /worlds', async () => {
  const rw = await fetch(`${base()}/api/characters/wizard`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '夜车长', concept: '午夜末班车上只收旧车票的检票员', presetId: 'dzmm', useLlm: true, save: true }),
  });
  assert.equal(rw.status, 201);
  const jw = await rw.json();
  wizCharId = jw.character.id;
  assert.equal(jw.usedLlm, true);

  // 创建世界观并关联到夜车长
  const rWorld = await fetch(`${base()}/api/worlds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '环城夜线',
      description: '零点之后才出现的十三号环线。',
      lorebook: { entries: [{ keys: ['站台'], content: '第七站台停在旧水塔下。' }] },
    }),
  });
  assert.equal(rWorld.status, 201);
  const world = await rWorld.json();

  const rLink = await fetch(`${base()}/api/characters/${wizCharId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ worldId: world.id }),
  });
  assert.equal(rLink.status, 200);

  // 编辑开场白与角色世界书
  const rg = await fetch(`${base()}/api/characters/${wizCharId}/greetings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      first_mes: '「车票递过来。」',
      alternate_greetings: ['「下一站是旧水塔，确定要坐？」'],
    }),
  });
  assert.equal(rg.status, 200);
  const eg = await rg.json();
  assert.deepEqual(eg.alternateGreetings, ['「下一站是旧水塔，确定要坐？」']);

  const rb = await fetch(`${base()}/api/characters/${wizCharId}/book`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '列车守则',
      entries: [{ name: '旧车票', keys: ['旧车票'], content: '褪色的蓝字车票能进末节车厢。' }],
    }),
  });
  assert.equal(rb.status, 200);
  assert.equal((await rb.json()).book.entries.length, 1);
});

await check('多开场白开聊 + 三旋钮持久化 + 提示词检查器返回 lorebookHits 与 knobs', async () => {
  const rc = await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: wizCharId, greetingIndex: 1 }),
  });
  assert.equal(rc.status, 201);
  const chat = await rc.json();
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].role, 'assistant');
  assert.match(chat.messages[0].body, /旧水塔/);
  assert.equal(chat.world.name, '环城夜线');

  // 调整三旋钮
  const rs = await fetch(`${base()}/api/chats/${chat.id}/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      positiveBiasLevel: 'high',
      userImpersonationLevel: 'limited',
      contextRelayMode: 'auto',
    }),
  });
  assert.equal(rs.status, 200);
  const chat2 = await rs.json();
  assert.equal(chat2.knobs.positiveBiasLevel, 'high');
  assert.equal(chat2.knobs.userImpersonationLevel, 'limited');
  assert.equal(chat2.knobs.contextRelayMode, 'auto');

  // 非法旋钮值返回 400
  const rBad = await fetch(`${base()}/api/chats/${chat.id}/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ positiveBiasLevel: 'invalid-knob' }),
  });
  assert.equal(rBad.status, 400);

  // 检查 /prompt 输出里的 world lore + card lore + knobs
  const rp = await fetch(`${base()}/api/chats/${chat.id}/prompt?text=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '我把旧车票递给他，问第七站台在哪。' }),
  });
  assert.equal(rp.status, 200);
  const jp = await rp.json();
  assert.ok(jp.lorebookHits.some((h) => /旧水塔/.test(h.content)), '应命中挂接世界观条目');
  assert.ok(jp.lorebookHits.some((h) => /末节车厢/.test(h.content)), '应命中卡内世界书条目');
  assert.match(jp.system, /积极/);
  assert.match(jp.system, /防代演：严格/);
  assert.match(jp.postHistory, /接力锚点/);
});

await check('平行分支：生成新分支、状态重算、在 0/1 分支间切换一致', async () => {
  const rc = await fetch(`${base()}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: derivedCharId }),
  });
  const chat = await rc.json();

  // 发一轮消息
  const rMsg = await fetch(`${base()}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '第一句话' }),
  });
  await rMsg.text();

  const detail1 = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  const a1 = detail1.messages.at(-1);
  assert.equal(detail1.state.AFF_A, 2);

  // 为该助手消息生成第二个分支
  const rBranch = await fetch(`${base()}/api/chats/${chat.id}/messages/${a1.id}/variant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(rBranch.status, 200);
  await rBranch.text();

  const detail2 = await (await fetch(`${base()}/api/chats/${chat.id}`)).json();
  const a2 = detail2.messages.at(-1);
  assert.equal(detail2.messages.length, 2, '分支不应新增消息行数');
  assert.equal(a2.meta.variants.length, 2);
  assert.equal(a2.meta.variantIndex, 1);
  assert.equal(detail2.state.AFF_A, 2, '分支是从同一前置状态重放，不是 2+2=4');

  // 切回第 0 个分支
  const rSel = await fetch(`${base()}/api/chats/${chat.id}/messages/${a1.id}/variant`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ index: 0 }),
  });
  assert.equal(rSel.status, 200);
  const jSel = await rSel.json();
  assert.equal(jSel.message.meta.variantIndex, 0);
  assert.equal(jSel.state.AFF_A, 2);
});

await check('CLI --derive --save 端到端', () => {
  const sampleFile = path.join(tmpRoot, 'dzmm-cli-sample.txt');
  fs.writeFileSync(sampleFile, '姓名：沈星\n身份标签：夜班电台主播\n性格核心：外热内冷\n行为习惯：整理耳机线\n当前处境：暴雨夜值班\n', 'utf8');
  const cliData = path.join(tmpRoot, 'cli-data');
  const out = execFileSync(process.execPath, [
    'src/cli/import.js', '--derive', sampleFile, '--save', '--no-llm',
  ], {
    cwd: process.cwd(),
    env: { ...process.env, CAVEDUCK_DATA: cliData },
    encoding: 'utf8',
  });
  assert.match(out, /dzmm-doc/);
  assert.match(out, /已入库/);
});

await check('关服务', async () => {
  running.server.closeAllConnections?.();
  await new Promise((r) => running.server.close(r));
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
try { store.close(); } catch { /* 已关 */ }
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 句柄 */ }
