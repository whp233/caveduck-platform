// M5 验收：角色卡 12 段结构 + 状态栏配置编辑。
//
// 跑法：node tests/m5.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { blankCard } from '../src/core/card.js';
import {
  SECTION_DEFS, SECTION_KEYS, readSections, writeSections, renderSectionsBlock,
  sectionStats, writeWidget, WidgetError,
} from '../src/core/sections.js';
import { renderCardBlock, buildPrompt } from '../src/core/prompt.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { start } from '../src/server/app.js';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m5-'));
console.log(`M5 卡编辑器验收 · Node ${process.version}`);

function makeCard() {
  const card = blankCard('艾莉莎');
  card.data.description = '旧书店的店主。';
  card.data.personality = '话少';
  card.data.tags = ['日常'];
  return card;
}

// ---------------------------------------------------------------------------
section('1 12 段结构');
// ---------------------------------------------------------------------------
await check('恰好 12 段，key 唯一', () => {
  assert.equal(SECTION_DEFS.length, 12);
  assert.equal(new Set(SECTION_KEYS).size, 12);
  for (const def of SECTION_DEFS) {
    assert.ok(def.label, def.key);
    assert.ok(def.fields.length >= 1, def.key);
  }
});

await check('空卡读出来是「全空但结构完整」', () => {
  const s = readSections(makeCard());
  assert.deepEqual(Object.keys(s), SECTION_KEYS);
  assert.equal(s.basic.identity, '');
  assert.equal(s.secrets.trigger, '');
});

await check('写入后能读回，未给的字段保持空', () => {
  const card = writeSections(makeCard(), {
    basic: { identity: '店主', age: '27' },
    speech: { style: '句子很短' },
  });
  const s = readSections(card);
  assert.equal(s.basic.identity, '店主');
  assert.equal(s.basic.age, '27');
  assert.equal(s.basic.gender, '');
  assert.equal(s.speech.style, '句子很短');
});

await check('局部合并不会清掉其它段', () => {
  const first = writeSections(makeCard(), { basic: { identity: '店主' }, life: { text: '六点开门' } });
  const second = writeSections(first, { basic: { age: '27' } });
  const s = readSections(second);
  assert.equal(s.basic.identity, '店主');
  assert.equal(s.basic.age, '27');
  assert.equal(s.life.text, '六点开门');
});

await check('清空一段会把它从存储里删掉', () => {
  const withText = writeSections(makeCard(), { life: { text: '六点开门' } });
  assert.ok(withText.data.extensions.caveduck.sections.life);
  const cleared = writeSections(withText, { life: { text: '   ' } });
  assert.equal(cleared.data.extensions.caveduck?.sections?.life, undefined);
});

await check('未知段 / 未知字段被忽略', () => {
  const card = writeSections(makeCard(), { nope: { text: 'x' }, basic: { hack: 'y', identity: '店主' } });
  const s = readSections(card);
  assert.equal(s.basic.identity, '店主');
  assert.equal(s.basic.hack, undefined);
  assert.equal(card.data.extensions.caveduck.sections.nope, undefined);
});

await check('不修改传入的 card', () => {
  const card = makeCard();
  writeSections(card, { basic: { identity: '店主' } });
  assert.equal(card.data.extensions.caveduck, undefined);
});

await check('sectionStats 给出每段字数与是否填写', () => {
  const stats = sectionStats(writeSections(makeCard(), { speech: { style: '短句' } }));
  assert.equal(stats.length, 12);
  assert.equal(stats.find((s) => s.key === 'speech').filled, true);
  assert.equal(stats.find((s) => s.key === 'speech').chars, 2);
  assert.equal(stats.find((s) => s.key === 'habits').filled, false);
});

// ---------------------------------------------------------------------------
section('2 进提示词');
// ---------------------------------------------------------------------------
await check('renderSectionsBlock 按段输出，跳过对外简介', () => {
  const card = writeSections(makeCard(), {
    basic: { identity: '店主', age: '27' },
    secrets: { text: '她认识你', trigger: '雨停之后' },
    publicDesc: { text: '巷子尽头的旧书店' },
  });
  const block = renderSectionsBlock(card);
  assert.match(block, /【基本信息】\n身份：店主\n年龄：27/);
  assert.match(block, /【秘密】\n秘密内容：她认识你\n触发条件：雨停之后/);
  assert.doesNotMatch(block, /对外简介/);
});

await check('单字段段不重复写字段名', () => {
  const block = renderSectionsBlock(writeSections(makeCard(), { appearance: { text: '深色长发' } }));
  assert.match(block, /【外貌】\n深色长发/);
  assert.doesNotMatch(block, /外貌描写/);
});

await check('角色卡块里出现 12 段，位置在场景之后', () => {
  const card = writeSections(makeCard(), { speech: { style: '句子很短' } });
  card.data.scenario = '雨夜';
  const block = renderCardBlock(card);
  assert.match(block, /当前场景：\n雨夜/);
  assert.ok(block.indexOf('当前场景') < block.indexOf('【说话方式】'));
  assert.match(block, /句子很短/);
});

await check('整轮提示词里也带上', () => {
  const card = writeSections(makeCard(), { habits: { text: '擦杯子' } });
  const p = buildPrompt({ card, input: '我推门进去。' });
  assert.match(p.system, /【习惯与小动作】/);
  assert.match(p.system, /擦杯子/);
});

await check('没有 12 段时不影响原有卡', () => {
  const block = renderCardBlock(makeCard());
  assert.doesNotMatch(block, /【(基本信息|说话方式|习惯与小动作|秘密)】/);
  assert.match(block, /旧书店的店主/);
});

// ---------------------------------------------------------------------------
section('3 状态栏配置');
// ---------------------------------------------------------------------------
const WIDGET_TEMPLATE = '<div>{{TIME}} {{txt_title}} {{AFF_A}}</div>';

await check('写模板即可启用，labels 只收 txt_*', () => {
  const card = writeWidget(makeCard(), {
    template: WIDGET_TEMPLATE,
    labels: { txt_title: '时刻', other: '不该出现' },
    stateVars: ['TIME', 'AFF_A', 'TIME', 'txt_x'],
  });
  const w = card.data.extensions.widget;
  assert.equal(w.template, WIDGET_TEMPLATE);
  assert.deepEqual(w.labels, { txt_title: '时刻' });
  assert.deepEqual(w.state_vars, ['TIME', 'AFF_A']);
});

await check('空模板 / enabled=false 等于删掉状态栏', () => {
  const withWidget = writeWidget(makeCard(), { template: WIDGET_TEMPLATE });
  assert.ok(withWidget.data.extensions.widget);
  const off = writeWidget(withWidget, { enabled: false });
  assert.equal(off.data.extensions.widget, undefined);
  const blank = writeWidget(withWidget, { template: '   ' });
  assert.equal(blank.data.extensions.widget, undefined);
});

await check('非法输入抛 WidgetError', () => {
  assert.throws(() => writeWidget(makeCard(), { template: 'x'.repeat(60_001) }), WidgetError);
  assert.throws(() => writeWidget(makeCard(), { labels: [] }), WidgetError);
  assert.throws(() => writeWidget(makeCard(), { stateVars: 'TIME' }), WidgetError);
  assert.throws(() => writeWidget(makeCard(), { stateVars: Array.from({ length: 81 }, (_, i) => `V${i}`) }), WidgetError);
});

await check('varDoc 只保留非空说明', () => {
  const card = writeWidget(makeCard(), {
    template: WIDGET_TEMPLATE,
    stateVars: ['TIME'],
    varDoc: { TIME: 'HH:MM', EMPTY: '   ' },
  });
  assert.deepEqual(card.data.extensions.widget.var_doc, { TIME: 'HH:MM' });
});

// ---------------------------------------------------------------------------
section('4 卡库与 HTTP');
// ---------------------------------------------------------------------------
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const character = library.create({ name: '艾莉莎', card: makeCard() });

await check('editor 返回定义、取值、统计与字段', () => {
  const e = library.editor(character.id);
  assert.equal(e.defs.length, 12);
  assert.equal(e.sections.basic.identity, '');
  assert.equal(e.stats.length, 12);
  assert.equal(e.fields.description, '旧书店的店主。');
  assert.equal(e.widget, null);
});

await check('updateSections 落库并同步冗余列', () => {
  const e = library.updateSections(character.id, { basic: { identity: '店主' } });
  assert.equal(e.sections.basic.identity, '店主');
  const row = library.get(character.id);
  assert.equal(row.name, '艾莉莎');
});

await check('updateFields 改大口袋字段', () => {
  const e = library.updateFields(character.id, { scenario: '雨夜', description: '改过的描述' });
  assert.equal(e.fields.scenario, '雨夜');
  assert.equal(library.detail(character.id).card.data.description, '改过的描述');
});

await check('updateWidget 落库，卡片详情里能看到', () => {
  const e = library.updateWidget(character.id, { template: WIDGET_TEMPLATE, stateVars: ['TIME'] });
  assert.equal(e.widget.template, WIDGET_TEMPLATE);
  assert.equal(library.detail(character.id).summary.spec, 'chara_card_v3');
});

await check('找不到卡时 editor / 更新都返回 null', () => {
  assert.equal(library.editor('nope'), null);
  assert.equal(library.updateSections('nope', {}), null);
  assert.equal(library.updateWidget('nope', {}), null);
  assert.equal(library.updateFields('nope', {}), null);
});

let running = null;
await check('起服务', async () => {
  running = await start({ port: 0, library });
  assert.ok(running.port > 0);
});
const base = () => running.url;

await check('GET /editor', async () => {
  const r = await fetch(`${base()}/api/characters/${character.id}/editor`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.defs.length, 12);
  assert.ok(j.widget.template.includes('{{TIME}}'));
});

await check('PATCH /sections 与 /fields', async () => {
  const r1 = await fetch(`${base()}/api/characters/${character.id}/sections`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sections: { speech: { style: '句子很短' } } }),
  });
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).sections.speech.style, '句子很短');

  const r2 = await fetch(`${base()}/api/characters/${character.id}/fields`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fields: { personality: '话更少了' } }),
  });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).fields.personality, '话更少了');
});

await check('PATCH /widget 正常与 400', async () => {
  const ok = await fetch(`${base()}/api/characters/${character.id}/widget`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ widget: { template: '<p>{{TIME}}</p>', stateVars: ['TIME'] } }),
  });
  assert.equal(ok.status, 200);

  const bad = await fetch(`${base()}/api/characters/${character.id}/widget`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ widget: { stateVars: 'TIME' } }),
  });
  assert.equal(bad.status, 400);
});

await check('未知卡 404', async () => {
  assert.equal((await fetch(`${base()}/api/characters/nope/editor`)).status, 404);
  assert.equal((await fetch(`${base()}/api/characters/nope/sections`, { method: 'PATCH' })).status, 404);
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