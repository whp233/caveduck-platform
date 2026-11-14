// 全文检索（FTS5 + unicode61 + 写入侧逐字切分）。
//
// 为什么必须切分：unicode61 不把中文当词切，未切分的整句在 FTS 里是一个巨型 token，
// 两字词查询 0 命中；trigram 按 3 字符切，两字词同样 0 命中（见 spike/sqlite-fts.mjs）。
// 所以写入 "钟楼" 前变成 "钟 楼"，检索侧也变成 "钟 楼"（AND 语义）。
//
// 代价：多字词会召回「含相同字但不相邻」的句子。对「回忆旧轮次」这个用途，
// 召回率比精确率高更重要；要精确相邻可传 { mode: 'phrase' }。
//
// 副作用：写进 FTS 的 body 是带空格的切分文本，不等于原文。
// 需要原文时一律 JOIN message 表取 body，不要直接显示 FTS 里的 body。

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}_]/u;

/**
 * 中文逐字加空格，拉丁词保持完整。
 *   '钟楼下的 gate 门' -> '钟 楼 下 的 gate 门'
 */
export function segment(text) {
  if (!text) return '';
  const out = [];
  let word = '';

  const flush = () => {
    if (word) { out.push(word); word = ''; }
  };

  for (const ch of String(text)) {
    if (CJK.test(ch)) {
      flush();
      out.push(ch);
    } else if (WORD.test(ch)) {
      word += ch;
    } else {
      flush();
    }
  }
  flush();
  return out.join(' ');
}

/** 把用户输入变成安全的 FTS5 MATCH 表达式。 */
export function toMatchQuery(text, mode = 'and') {
  const tokens = segment(text).split(' ').filter(Boolean);
  if (!tokens.length) return null;
  const quoted = tokens.map((t) => `"${t.replace(/"/g, '""')}"`);
  return mode === 'phrase' ? quoted.join(' ') : quoted.join(' AND ');
}

export function indexMessage(db, { id, chatId, body }) {
  const text = body || '';
  if (!text) {
    db.prepare('DELETE FROM message_fts WHERE rowid = ?').run(id);
    return;
  }
  db.prepare('DELETE FROM message_fts WHERE rowid = ?').run(id);
  db.prepare('INSERT INTO message_fts (rowid, body, chat_id) VALUES (?,?,?)')
    .run(id, segment(text), chatId);
}

export function unindexMessage(db, id) {
  db.prepare('DELETE FROM message_fts WHERE rowid = ?').run(id);
}

/** 消息正文被改写（编辑历史）后重建它自己的索引。 */
export function reindexMessage(db, id) {
  const row = db.prepare('SELECT id, chat_id, body FROM message WHERE id = ?').get(id);
  if (!row) return unindexMessage(db, id);
  return indexMessage(db, { id: row.id, chatId: row.chat_id, body: row.body });
}

/** 整库重建（改了切分策略或从老库迁移时用）。 */
export function reindexAll(db, { chatId } = {}) {
  const rows = chatId
    ? db.prepare('SELECT id, chat_id, body FROM message WHERE chat_id = ?').all(chatId)
    : db.prepare('SELECT id, chat_id, body FROM message').all();

  const del = chatId
    ? db.prepare('DELETE FROM message_fts WHERE chat_id = ?')
    : db.prepare('DELETE FROM message_fts');

  del.run(...(chatId ? [chatId] : []));
  for (const r of rows) indexMessage(db, { id: r.id, chatId: r.chat_id, body: r.body });
  return rows.length;
}

/**
 * 检索历史消息。
 * @returns {Array<{id, chat_id, role, body, created_at, score}>}
 */
export function searchMessages(db, query, {
  chatId, limit = 5, mode = 'and', offset = 0, roles,
} = {}) {
  const match = toMatchQuery(query, mode);
  if (!match) return [];

  const where = ['message_fts MATCH ?'];
  const args = [match];
  if (chatId) { where.push('f.chat_id = ?'); args.push(chatId); }
  if (roles?.length) {
    where.push(`m.role IN (${roles.map(() => '?').join(',')})`);
    args.push(...roles);
  }

  const sql = `
    SELECT m.id, m.chat_id, m.role, m.body, m.created_at,
           bm25(message_fts) AS score
      FROM message_fts f
      JOIN message m ON m.id = f.rowid
     WHERE ${where.join(' AND ')}
     ORDER BY score, m.id DESC
     LIMIT ? OFFSET ?
  `;
  return db.prepare(sql).all(...args, limit, offset);
}

/** 索引与消息表是否一致（测试 / 自检用）。 */
export function checkIndexIntegrity(db) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM message WHERE body <> \'\'').get().n;
  const indexed = db.prepare(`
    SELECT COUNT(*) AS n FROM message m JOIN message_fts f ON f.rowid = m.id WHERE m.body <> ''
  `).get().n;
  const orphans = db.prepare(`
    SELECT COUNT(*) AS n FROM message_fts f LEFT JOIN message m ON m.id = f.rowid WHERE m.id IS NULL
  `).get().n;
  return { total, indexed, orphans, ok: total === indexed && orphans === 0 };
}
