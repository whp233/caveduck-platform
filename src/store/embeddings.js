// 向量索引仓储。
//
// 一张表同时服务消息与记忆：
//   owner_kind  'message' | 'memory'
//   owner_id    消息 id 转字符串 / 记忆 id 转字符串
//   chat_id     冗余一列，按会话过滤时不用 JOIN
//   model       哪个 embedding 模型算的 —— 换模型后旧行自然失效，不用删库
//   text_hash   正文指纹；正文改过（编辑消息 / 重写记忆）就重建这一条
//
// 主键是 (owner_kind, owner_id, model)：同一个模型对同一条内容只存一份，
// 换模型是新增行而不是覆盖，切回来还能复用。
import { now } from './db.js';

export const EMBEDDING_KINDS = ['message', 'memory', 'lore'];

function assertKind(kind) {
  if (!EMBEDDING_KINDS.includes(kind)) throw new Error(`未知向量类型：${kind}`);
}

export function upsertEmbedding(db, {
  kind, ownerId, chatId = null, model, vec, textHash, dim = null,
} = {}) {
  assertKind(kind);
  if (!model) throw new Error('upsertEmbedding 需要 model');
  if (!vec) throw new Error('upsertEmbedding 需要 vec');
  const d = Number(dim ?? vec.length ?? 0);
  db.prepare(`
    INSERT INTO embedding (owner_kind, owner_id, chat_id, model, dim, vec, text_hash, created_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(owner_kind, owner_id, model) DO UPDATE SET
      chat_id = excluded.chat_id,
      dim = excluded.dim,
      vec = excluded.vec,
      text_hash = excluded.text_hash,
      created_at = excluded.created_at
  `).run(kind, String(ownerId), chatId ?? null, String(model), d, vec, String(textHash ?? ''), now());
  return { kind, ownerId: String(ownerId), chatId: chatId ?? null, model: String(model), dim: d };
}

export function getEmbedding(db, kind, ownerId, model) {
  return db.prepare(
    'SELECT * FROM embedding WHERE owner_kind = ? AND owner_id = ? AND model = ?',
  ).get(kind, String(ownerId), String(model)) ?? null;
}

export function listEmbeddings(db, { kind, chatId = null, model, limit = 5000 } = {}) {
  assertKind(kind);
  if (!model) throw new Error('listEmbeddings 需要 model');
  if (chatId) {
    return db.prepare(`
      SELECT * FROM embedding
       WHERE owner_kind = ? AND chat_id = ? AND model = ?
       ORDER BY CAST(owner_id AS INTEGER), owner_id
       LIMIT ?
    `).all(kind, chatId, String(model), limit);
  }
  return db.prepare(`
    SELECT * FROM embedding
     WHERE owner_kind = ? AND model = ?
     ORDER BY created_at DESC
     LIMIT ?
  `).all(kind, String(model), limit);
}

export function deleteEmbedding(db, kind, ownerId, model) {
  return db.prepare(
    'DELETE FROM embedding WHERE owner_kind = ? AND owner_id = ? AND model = ?',
  ).run(kind, String(ownerId), String(model)).changes;
}

/** 删会话时兜底清索引（message 有级联，embedding 没有外键）。 */
export function deleteEmbeddingsForChat(db, chatId) {
  return db.prepare('DELETE FROM embedding WHERE chat_id = ?').run(chatId).changes;
}

export function embeddingStats(db, { kind = null, chatId = null, model = null } = {}) {
  const where = [];
  const args = [];
  if (kind) { where.push('owner_kind = ?'); args.push(kind); }
  if (chatId) { where.push('chat_id = ?'); args.push(chatId); }
  if (model) { where.push('model = ?'); args.push(String(model)); }
  const sql = `SELECT COUNT(*) AS n, MAX(created_at) AS lastAt FROM embedding${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
  return db.prepare(sql).get(...args);
}

/** 清理非当前模型的旧向量索引（可选仅清某会话）。 */
export function pruneOtherModels(db, { keepModel, chatId = null } = {}) {
  if (!keepModel) throw new Error('pruneOtherModels 需要 keepModel');
  const res = chatId
    ? db.prepare('DELETE FROM embedding WHERE chat_id = ? AND model <> ?').run(chatId, String(keepModel))
    : db.prepare('DELETE FROM embedding WHERE model <> ?').run(String(keepModel));
  return { deleted: Number(res.changes), keepModel: String(keepModel) };
}

/** 按模型汇总当前索引条数，便于设置页提示有多少过期索引。 */
export function listModelCounts(db, { chatId = null } = {}) {
  return chatId
    ? db.prepare('SELECT model, COUNT(*) AS count FROM embedding WHERE chat_id = ? GROUP BY model ORDER BY count DESC').all(chatId)
    : db.prepare('SELECT model, COUNT(*) AS count FROM embedding GROUP BY model ORDER BY count DESC').all();
}

/** 会话里需要（重）建索引的消息：附带已存指纹，调用方在 JS 里比对。 */
export function messageRowsForIndex(db, chatId, model) {
  return db.prepare(`
    SELECT m.id, m.chat_id, m.role, m.body, e.text_hash AS indexed_hash
      FROM message m
      LEFT JOIN embedding e
        ON e.owner_kind = 'message'
       AND e.owner_id = CAST(m.id AS TEXT)
       AND e.model = ?
     WHERE m.chat_id = ? AND m.body <> ''
     ORDER BY m.id
  `).all(String(model), chatId);
}

/** 记忆里值得做语义召回的类型：key_moment（历史节点）与 summary 归档。 */
export const VECTOR_MEMORY_KINDS = ['key_moment', 'summary'];

export function memoryRowsForIndex(db, chatId, model) {
  const kinds = VECTOR_MEMORY_KINDS.map(() => '?').join(',');
  return db.prepare(`
    SELECT m.id, m.chat_id, m.kind, m.content, e.text_hash AS indexed_hash
      FROM memory m
      LEFT JOIN embedding e
        ON e.owner_kind = 'memory'
       AND e.owner_id = CAST(m.id AS TEXT)
       AND e.model = ?
     WHERE m.chat_id = ? AND m.content <> '' AND m.kind IN (${kinds})
     ORDER BY m.id
  `).all(String(model), chatId, ...VECTOR_MEMORY_KINDS);
}
