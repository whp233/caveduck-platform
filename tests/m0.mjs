// M0 验收：数据层能建卡、存会话、检索。
//
// 跑法：node tests/m0.mjs        （npm test 同）
// 期望：全部 PASS，退出码 0。任何断言失败直接非 0，CI / 手工都能当门槛。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, migrate, LATEST_VERSION } from '../src/store/db.js';
import { openStore } from '../src/store/index.js';
import * as ch from '../src/store/characters.js';
import * as ct from '../src/store/chats.js';
import * as ms from '../src/store/messages.js';
import * as mem from '../src/store/memories.js';
import * as se from '../src/store/search.js';

// ---------------------------------------------------------------------------
// 迷你测试器
// ---------------------------------------------------------------------------
let pass = 0;
const failures = [];
let current = '';

function section(name) {
  current = name;
  console.log(`\n── ${name}`);
}

function check(label, fn) {
  try {
    fn();
    pass++;
    console.log(`  PASS  ${label}`);
  } catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${err.message.split('\n')[0]}`);
  }
}

// ---------------------------------------------------------------------------
// 环境
// ---------------------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m0-'));
const dbFile = path.join(dir, 'test.db');

console.log(`M0 数据层验收 · Node ${process.version}`);
console.log(`临时库: ${dbFile}`);

// ---------------------------------------------------------------------------
// 1. 迁移
// ---------------------------------------------------------------------------
section('1 迁移');

let db = openDb({ file: dbFile });

check('user_version 到最新', () => {
  const v = db.prepare('PRAGMA user_version').get().user_version;
  assert.equal(v, LATEST_VERSION);
});

check('表齐全', () => {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all()
    .map((r) => r.name);
  for (const t of ['world', 'personal', 'character', 'chat', 'message', 'memory', 'message_fts']) {
    assert.ok(names.includes(t), `缺表 ${t}`);
  }
});

check('WAL 已开', () => {
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
});

check('外键已开', () => {
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
});

check('重复打开幂等（不重复建表）', () => {
  const before = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n;
  db.close();
  db = openDb({ file: dbFile });
  const after = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n;
  assert.equal(after, before);
});

check('拒绝打开更新版本的库（防降级写坏）', () => {
  const other = openDb({ memory: true });
  other.exec('PRAGMA user_version = 999');
  assert.throws(() => migrate(other), /高于代码支持/);
  other.close();
});

// ---------------------------------------------------------------------------
// 2. 角色卡
// ---------------------------------------------------------------------------
section('2 角色卡');

const world = ch.createWorld(db, { name: '迷雾山庄', description: '山中的私立女校，1920 年代初。' });

const card = ch.blankCard('艾莉莎');
card.data.description = '风纪委员，红色发带，说话很轻。';
card.data.personality = '克制、警觉、对规则近乎偏执。';
card.data.tags = ['女校', '风纪委员'];

let elise;
check('建卡（card_json 完整存回）', () => {
  elise = ch.createCharacter(db, { worldId: world.id, card, nickname: '艾莉' });
  assert.ok(elise.id);
  assert.equal(elise.name, '艾莉莎');
  assert.equal(elise.card.data.personality, card.data.personality);
  assert.equal(elise.nickname, '艾莉');
  assert.deepEqual(elise.tags, ['女校', '风纪委员']);
});

check('列表含会话数', () => {
  const list = ch.listCharacters(db, { worldId: world.id });
  assert.equal(list.length, 1);
  assert.equal(list[0].chat_count, 0);
});

check('按名搜索', () => {
  assert.equal(ch.listCharacters(db, { q: '艾莉' }).length, 1);
  assert.equal(ch.listCharacters(db, { q: '不存在的名字' }).length, 0);
});

check('改卡时同步 name / tags 冗余列', () => {
  const next = structuredClone(elise.card);
  next.data.name = '艾莉莎·布朗';
  next.data.tags = ['女校'];
  const updated = ch.updateCharacter(db, elise.id, { card: next });
  assert.equal(updated.name, '艾莉莎·布朗');
  assert.deepEqual(updated.tags, ['女校']);
});

check('只改 nickname 不动机 let 卡', () => {
  const updated = ch.updateCharacter(db, elise.id, { nickname: '小艾' });
  assert.equal(updated.nickname, '小艾');
  assert.equal(updated.card.data.name, '艾莉莎·布朗');
});

// ---------------------------------------------------------------------------
// 3. 会话
// ---------------------------------------------------------------------------
section('3 会话');

let chat;
check('建会话', () => {
  chat = ct.createChat(db, { characterId: elise.id, title: '第一天' });
  assert.equal(chat.character_id, elise.id);
  assert.equal(chat.pinned, false);
  assert.deepEqual(chat.state, {});
});

check('状态增量合并（null 不覆盖）', () => {
  ct.mergeChatState(db, chat.id, { TIME: '22:10', AFF_A: 10 });
  ct.mergeChatState(db, chat.id, { TIME: '22:40', AFF_A: null, LOC: '钟楼' });
  const c = ct.getChat(db, chat.id);
  assert.equal(c.state.TIME, '22:40');
  assert.equal(c.state.AFF_A, 10);
  assert.equal(c.state.LOC, '钟楼');
});

check('置顶参与排序', () => {
  const other = ct.createChat(db, { characterId: elise.id, title: '第二天' });
  ct.pinChat(db, other.id, true);
  const list = ct.listChats(db, { characterId: elise.id });
  assert.equal(list[0].id, other.id);
  assert.equal(list[0].pinned, true);
});

check('首条消息自动定标题', () => {
  const c = ct.createChat(db, { characterId: elise.id });
  ct.maybeAutoTitle(db, c.id, '我想去钟楼看看');
  assert.equal(ct.getChat(db, c.id).title, '我想去钟楼看看');
  // 已有标题不覆盖
  ct.maybeAutoTitle(db, chat.id, '别的内容');
  assert.equal(ct.getChat(db, chat.id).title, '第一天');
});

// ---------------------------------------------------------------------------
// 4. 消息 + 索引
// ---------------------------------------------------------------------------
section('4 消息');

const corpus = [
  ['assistant', '艾莉莎把手指竖在嘴唇前，先侧头听了听门外的动静。'],
  ['user', '我压低声音问：钟楼那边今晚有人吗？'],
  ['assistant', '走廊里只剩下管理员远去的脚步声，一下，又一下，慢得像在数数。'],
  ['assistant', '塞西尔在礼拜结束后叫住了你，说校规第三条不是给人看的。'],
  ['assistant', '阿德莱德站在钟楼下面，手里握着一串钥匙。'],
  ['user', '朱莉娅塞给你一张折过的小纸片，说别让舍监看见。'],
];

let appended = [];
check('追加 6 条', () => {
  appended = corpus.map(([role, body]) => ms.appendMessage(db, {
    chatId: chat.id, role, body, raw: `${body}\n\`\`\`state\n{"AFF_A":11}\n\`\`\``,
  }));
  assert.equal(appended.length, 6);
  assert.ok(appended[0].id < appended[5].id, 'id 应递增');
  assert.equal(ms.countMessages(db, chat.id), 6);
});

check('raw 与 body 分开存', () => {
  const m = ms.getMessage(db, appended[0].id);
  assert.ok(m.raw.includes('```state'));
  assert.ok(!m.body.includes('```state'));
  assert.deepEqual(m.meta, {});
});

check('升序读取', () => {
  const rows = ms.listMessages(db, chat.id);
  assert.equal(rows.length, 6);
  assert.equal(rows[0].body, corpus[0][1]);
});

check('往回翻页（beforeId）', () => {
  const rows = ms.listMessages(db, chat.id, { beforeId: appended[3].id, limit: 2 });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].id, appended[2].id, '最后一条应是 id 上一个');
});

check('recentMessages 取最近 N 条升序', () => {
  const rows = ms.recentMessages(db, chat.id, 3);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].body, corpus[5][1]);
});

check('改正文后索引跟着改', () => {
  ms.updateMessage(db, appended[1].id, { body: '我压低声音问：储藏室那边今晚有人吗？' });
  const hit = se.searchMessages(db, '储藏室', { chatId: chat.id });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].id, appended[1].id);
  assert.equal(se.searchMessages(db, '钟楼', { chatId: chat.id }).length, 1, '旧正文里的钟楼应随索引消失');
});

check('删除消息后索引无残留', () => {
  const tmp = ms.appendMessage(db, { chatId: chat.id, role: 'assistant', body: '一句要删掉的临时台词，提到怀表。' });
  assert.equal(se.searchMessages(db, '怀表', { chatId: chat.id }).length, 1);
  ms.deleteMessage(db, tmp.id);
  assert.equal(se.searchMessages(db, '怀表', { chatId: chat.id }).length, 0);
  const integrity = se.checkIndexIntegrity(db);
  assert.ok(integrity.ok, `索引不一致 ${JSON.stringify(integrity)}`);
});

check('deleteMessagesAfter 清尾', () => {
  const c = ct.createChat(db, { characterId: elise.id });
  const a = ms.appendMessage(db, { chatId: c.id, role: 'user', body: 'a' });
  ms.appendMessage(db, { chatId: c.id, role: 'assistant', body: 'b' });
  ms.appendMessage(db, { chatId: c.id, role: 'user', body: 'c' });
  assert.equal(ms.deleteMessagesAfter(db, c.id, a.id), 2);
  assert.equal(ms.countMessages(db, c.id), 1);
});

// ---------------------------------------------------------------------------
// 5. 中文检索（M0 的核心验收）
// ---------------------------------------------------------------------------
section('5 中文检索');

check('两字词逐字切分能命中（钟楼）', () => {
  // 语料里原本两条含「钟楼」，其中一条在上面的编辑测试里改成了「储藏室」，故只剩 1 条
  const hits = se.searchMessages(db, '钟楼', { chatId: chat.id });
  assert.equal(hits.length, 1, `应命中 1 条，实际 ${hits.length}`);
});

check('两字词逐字切分能命中（校规 / 纸片）', () => {
  assert.equal(se.searchMessages(db, '校规', { chatId: chat.id }).length, 1);
  assert.equal(se.searchMessages(db, '纸片', { chatId: chat.id }).length, 1);
});

check('三字以上人名（阿德莱德）', () => {
  assert.equal(se.searchMessages(db, '阿德莱德', { chatId: chat.id }).length, 1);
});

check('召回不串会话', () => {
  const other = ct.createChat(db, { characterId: elise.id });
  ms.appendMessage(db, { chatId: other.id, role: 'user', body: '另一个会话也提到了钟楼。' });
  const scoped = se.searchMessages(db, '钟楼', { chatId: chat.id });
  assert.equal(scoped.length, 1);
  const all = se.searchMessages(db, '钟楼');
  assert.equal(all.length, 2);
});

check('拉丁词不被切碎（gate）', () => {
  ms.appendMessage(db, { chatId: chat.id, role: 'assistant', body: 'She waited by the gate, counting stars.' });
  const hits = se.searchMessages(db, 'gate', { chatId: chat.id });
  assert.equal(hits.length, 1);
  assert.equal(se.searchMessages(db, 'ga', { chatId: chat.id }).length, 0);
});

check('空查询返回空数组而不是抛错', () => {
  assert.deepEqual(se.searchMessages(db, '   ', { chatId: chat.id }), []);
});

check('FTS 语法字符不会炸（引号 / 星号 / 减号）', () => {
  assert.doesNotThrow(() => se.searchMessages(db, '"钟楼*" -校规', { chatId: chat.id }));
});

check('phrase 模式更严格', () => {
  const andHits = se.searchMessages(db, '钟楼', { chatId: chat.id, mode: 'and' });
  const phraseHits = se.searchMessages(db, '钟楼', { chatId: chat.id, mode: 'phrase' });
  assert.equal(andHits.length, phraseHits.length, '本语料里两种模式应一致');
  const loose = se.searchMessages(db, '钟校', { chatId: chat.id, mode: 'and' });
  assert.equal(loose.length, 0, '不相邻的字不该在同句里被 AND 拼出来');
});

check('reindexAll 重建后结果不变', () => {
  const before = se.searchMessages(db, '钟楼', { chatId: chat.id }).map((r) => r.id);
  se.reindexAll(db, { chatId: chat.id });
  const after = se.searchMessages(db, '钟楼', { chatId: chat.id }).map((r) => r.id);
  assert.deepEqual(after, before);
  assert.ok(se.checkIndexIntegrity(db).ok);
});

// ---------------------------------------------------------------------------
// 6. 记忆
// ---------------------------------------------------------------------------
section('6 记忆');

check('写三种记忆', () => {
  mem.addMemory(db, { chatId: chat.id, kind: 'locked_note', content: '艾莉莎左手有旧伤，从不当众露出来。' });
  mem.addMemory(db, { chatId: chat.id, kind: 'key_moment', content: '在钟楼下第一次拿到钥匙。' });
  mem.addMemory(db, { chatId: chat.id, kind: 'character_state', content: '艾莉莎：警惕，好感 11。', meta: { who: '艾莉莎' } });
  const counts = mem.memoryCounts(db, chat.id);
  assert.equal(counts.locked_note, 1);
  assert.equal(counts.key_moment, 1);
  assert.equal(counts.character_state, 1);
});

check('事实 upsert 同 key 覆盖', () => {
  mem.upsertFact(db, chat.id, '舍监姓名', '温特斯太太');
  mem.upsertFact(db, chat.id, '舍监姓名', '温特斯夫人');
  assert.equal(mem.factsMap(db, chat.id)['舍监姓名'], '温特斯夫人');
  assert.equal(mem.memoryCounts(db, chat.id).fact, 1);
});

check('滚动摘要同步 chat.summary 且锁定条不丢', () => {
  mem.rotateSummary(db, chat.id, '第一夜在钟楼下发生了对峙。');
  assert.equal(ct.getChat(db, chat.id).summary, '第一夜在钟楼下发生了对峙。');
  assert.equal(mem.listMemories(db, chat.id, { kind: 'locked_note' }).length, 1);
  assert.equal(mem.listMemories(db, chat.id, { kind: 'key_moment' }).length, 0, 'key_moment 应被摘要吞掉');
  assert.equal(mem.memoryCounts(db, chat.id).summary, 1, '摘要归档一条');
});

check('memoryBundle 供提示词直接使用', () => {
  const b = mem.memoryBundle(db, chat.id);
  assert.equal(b.lockedNotes.length, 1);
  assert.equal(b.facts['舍监姓名'], '温特斯夫人');
});

check('未知 kind 直接拒绝', () => {
  assert.throws(() => mem.addMemory(db, { chatId: chat.id, kind: 'made_up', content: 'x' }), /未知记忆类型/);
});

// ---------------------------------------------------------------------------
// 7. 级联
// ---------------------------------------------------------------------------
section('7 级联删除');

check('删角色带走会话 / 消息 / 记忆 / 索引', () => {
  const before = {
    chats: db.prepare('SELECT COUNT(*) AS n FROM chat WHERE character_id = ?').get(elise.id).n,
    msgs: db.prepare('SELECT COUNT(*) AS n FROM message WHERE chat_id = ?').get(chat.id).n,
    mems: db.prepare('SELECT COUNT(*) AS n FROM memory WHERE chat_id = ?').get(chat.id).n,
    fts: db.prepare('SELECT COUNT(*) AS n FROM message_fts').get().n,
  };
  assert.ok(before.chats >= 3 && before.msgs >= 6 && before.mems >= 3 && before.fts >= 6);

  ch.deleteCharacter(db, elise.id);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat WHERE character_id = ?').get(elise.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message WHERE chat_id = ?').get(chat.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory WHERE chat_id = ?').get(chat.id).n, 0);
  const integrity = se.checkIndexIntegrity(db);
  assert.equal(integrity.orphans, 0, `FTS 残留 ${integrity.orphans} 行`);
});

check('删会话说走消息，角色还在', () => {
  const c2 = ch.createCharacter(db, { name: '临时角色' });
  const s2 = ct.createChat(db, { characterId: c2.id });
  ms.appendMessage(db, { chatId: s2.id, role: 'user', body: '要走的消息，提到怀表和钟楼。' });
  ct.deleteChat(db, s2.id);
  assert.equal(ms.countMessages(db, s2.id), 0);
  assert.equal(se.searchMessages(db, '怀表', { chatId: s2.id }).length, 0);
  assert.ok(ch.getCharacter(db, c2.id));
});

check('删世界把卡解绑但不删卡', () => {
  const w = ch.createWorld(db, { name: '临时世界' });
  const c3 = ch.createCharacter(db, { name: '挂世界的卡', worldId: w.id });
  ch.deleteWorld(db, w.id);
  const back = ch.getCharacter(db, c3.id);
  assert.ok(back, '卡应还在');
  assert.equal(back.world_id, null);
});

// ---------------------------------------------------------------------------
// 8. 性能门槛
// ---------------------------------------------------------------------------
section('8 性能');

check('3000 条写入 < 3000ms（本机 4GB 内存）', () => {
  const c = ch.createCharacter(db, { name: '压测角色' });
  const s = ct.createChat(db, { characterId: c.id });
  const t0 = Date.now();
  db.exec('BEGIN');
  for (let i = 0; i < 3000; i++) {
    ms.appendMessage(db, {
      chatId: s.id,
      role: i % 2 ? 'user' : 'assistant',
      body: `第 ${i} 轮：${corpus[i % corpus.length][1]}`,
    });
  }
  db.exec('COMMIT');
  const dt = Date.now() - t0;
  console.log(`        3000 条（含 FTS 双写）：${dt} ms`);
  assert.ok(dt < 3000, `太慢：${dt}ms`);
  assert.ok(se.checkIndexIntegrity(db).ok);
});

// ---------------------------------------------------------------------------
// 9. 统一入口
// ---------------------------------------------------------------------------
section('9 openStore 门面');

check('门面可用 + close', () => {
  const store = openStore({ file: path.join(dir, 'facade.db') });
  const char = store.characters.createCharacter({ card: ch.blankCard('门面测试') });
  const c = store.chats.createChat({ characterId: char.id });
  store.messages.appendMessage({ chatId: c.id, role: 'user', body: '门面入口提到了钟楼。' });
  assert.equal(store.search.searchMessages('钟楼', { chatId: c.id }).length, 1);
  assert.equal(store.characters.countCharacters(), 1);
  store.close();
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
db.close();

console.log(`\n${'─'.repeat(50)}`);
if (failures.length) {
  console.log(`FAILED  ${failures.length} 项失败 / 共 ${pass + failures.length} 项`);
  for (const f of failures) console.log(`  [${f.section}] ${f.label}\n    ${f.err.stack.split('\n').slice(0, 3).join('\n    ')}`);
  process.exitCode = 1;
} else {
  console.log(`OK  ${pass} 项全部通过`);
}

// 清临时目录（失败时留证据）
if (!failures.length) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁，可忽略 */ }
} else {
  console.log(`\n临时库保留在: ${dir}`);
}
