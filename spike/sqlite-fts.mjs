// 探路 1：node:sqlite 能否扛住平台数据层
//
// 结论（Node 24.16 实测，SQLite 3.53.0）：
//   1. node:sqlite 内置可用，WAL 可开，5000 条插入 ~90ms，查询 <1ms。
//   2. FTS5 只带两个可用分词器：unicode61 和 trigram。
//      - trigram 天然按 3 字符切，中文两字词（钟楼 / 校规 / 纸片）**全部 0 命中**。
//      - unicode61 不切中文，除非**写入前按字加空格**（"钟 楼"），之后两字词正常命中。
//   所以平台版的中文检索必须走：写入侧逐字切分 + unicode61；或另接 jieba/pkuseg 分词。
//   本脚本把两条路线都跑一遍，输出对照。
//
// 运行：node spike/sqlite-fts.mjs
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(import.meta.dirname, '..', 'data');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'spike.db');
fs.rmSync(file, { force: true });

const db = new DatabaseSync(file);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE character(id TEXT PRIMARY KEY, name TEXT, card_json TEXT, created_at INTEGER);
CREATE TABLE chat(id TEXT PRIMARY KEY, character_id TEXT REFERENCES character(id), title TEXT,
                  state_json TEXT DEFAULT '{}', summary TEXT DEFAULT '', created_at INTEGER);
CREATE TABLE message(id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT REFERENCES chat(id),
                     role TEXT, body TEXT, state_json TEXT, created_at INTEGER);
`);

// 写入侧逐字切分，检索侧同样切分
const seg = (s) => [...s].join(' ');
db.exec(`CREATE VIRTUAL TABLE message_fts USING fts5(body, chat_id UNINDEXED, tokenize='unicode61');`);
// 对照：trigram 直接建在原文上
db.exec(`CREATE VIRTUAL TABLE message_fts_tri USING fts5(body, chat_id UNINDEXED, tokenize='trigram');`);

db.exec('BEGIN');
const insChar = db.prepare('INSERT INTO character VALUES(?,?,?,?)');
const insChat = db.prepare('INSERT INTO chat VALUES(?,?,?,?,?,?)');
const insMsg = db.prepare('INSERT INTO message(chat_id, role, body, created_at) VALUES(?,?,?,?)');
const insFts = db.prepare('INSERT INTO message_fts(body, chat_id) VALUES(?,?)');
const insTri = db.prepare('INSERT INTO message_fts_tri(body, chat_id) VALUES(?,?)');

insChar.run('c1', '迷雾山庄私立女校', '{}', Date.now());
insChat.run('chat1', 'c1', '第一次会话', '{"TIME":"22:10"}', '', Date.now());

const corpus = [
  '艾莉莎把手指竖在嘴唇前，先侧头听了听门外的动静。',
  '走廊里只剩下管理员远去的脚步声，一下，又一下，慢得像在数数。',
  '塞西尔在礼拜结束后叫住了你，说校规第三条不是给人看的。',
  '阿德莱德站在钟楼下面，手里握着一串钥匙。',
  '朱莉娅塞给你一张折过的小纸片，说别让舍监看见。',
];

const t0 = Date.now();
for (let i = 0; i < 5005; i++) {
  const body = i < corpus.length ? corpus[i] : `第${i}轮：${corpus[i % corpus.length]}`;
  insMsg.run('chat1', i % 2 ? 'user' : 'assistant', body, Date.now());
  insFts.run(seg(body), 'chat1');
  insTri.run(body, 'chat1');
}
db.exec('COMMIT');
console.log(`写入 5005 条（双索引）：${Date.now() - t0} ms`);

const qSeg = (kw) =>
  db.prepare(`SELECT body FROM message_fts WHERE message_fts MATCH ? AND chat_id=? LIMIT 1`)
    .all(seg(kw), 'chat1').map((r) => r.body);
const qTri = (kw) =>
  db.prepare(`SELECT body FROM message_fts_tri WHERE message_fts_tri MATCH ? AND chat_id=? LIMIT 1`)
    .all(kw, 'chat1').map((r) => r.body);

console.log('\n关键词     unicode61(逐字)   trigram');
for (const kw of ['艾莉莎', '钟楼', '校规', '纸片', '阿德莱德', '脚步声']) {
  const a = qSeg(kw).length;
  const b = qTri(kw).length;
  console.log(`${kw.padEnd(8)}  ${String(a).padStart(6)}          ${String(b).padStart(4)}  ${a && !b ? '<- trigram 漏' : ''}`);
}

console.log(`\n数据库大小: ${(fs.statSync(file).size / 1024 / 1024).toFixed(2)} MB`);
console.log(`SQLite ${db.prepare('SELECT sqlite_version() v').get().v} / WAL / 中文检索须逐字切分`);
db.close();
