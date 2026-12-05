// 消息仓储。
//
// 一次追加 = message 行 + FTS 行 + 会话 updated_at，包在一个事务里。
// 先落 raw 再解析状态块（M3）：raw 是模型原话，body 是剥离 ```state``` 后的正文，
// 中断时 raw 保留半截文本，body 允许为空。
import {
  now, toJson, hydrate, withTx, parseJson,
} from './db.js';
import { indexMessage, unindexMessage } from './search.js';
import { touchChat, maybeAutoTitle } from './chats.js';

const HYDRATE = { json: { state_patch_json: {}, meta_json: {} } };

export function appendMessage(db, {
  chatId, role, body = '', raw = null, statePatch = null, meta = {},
  characterId = null, speakerName = '', createdAt,
} = {}) {
  if (!chatId) throw new Error('appendMessage 需要 chatId');
  if (!['user', 'assistant', 'system'].includes(role)) {
    throw new Error(`非法 role: ${role}`);
  }

  const ts = createdAt ?? now();
  return withTx(db, () => {
    const res = db.prepare(`
      INSERT INTO message (chat_id, role, body, raw, state_patch_json, meta_json, character_id, speaker_name, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
      chatId, role, body, raw,
      statePatch == null ? null : toJson(statePatch, {}),
      toJson(meta, {}),
      characterId || null,
      String(speakerName ?? ''),
      ts,
    );
    const id = Number(res.lastInsertRowid);
    indexMessage(db, { id, chatId, body });
    touchChat(db, chatId, ts);
    return getMessage(db, id);
  });
}

export function getMessage(db, id) {
  return hydrate(db.prepare('SELECT * FROM message WHERE id = ?').get(id), HYDRATE);
}

/**
 * 按顺序取消息。
 * beforeId: 取 id < beforeId 的（往回翻历史）；afterId: 取 id > afterId 的（增量拉取）。
 * 返回始终按 id 升序。
 */
export function listMessages(db, chatId, {
  limit = 50, beforeId, afterId, order = 'asc',
} = {}) {
  const where = ['chat_id = ?'];
  const args = [chatId];
  if (beforeId != null) { where.push('id < ?'); args.push(beforeId); }
  if (afterId != null) { where.push('id > ?'); args.push(afterId); }

  // 往回翻时先按倒序取最近 N 条，再翻正
  const desc = beforeId != null;
  const sql = `
    SELECT * FROM message WHERE ${where.join(' AND ')}
     ORDER BY id ${desc ? 'DESC' : 'ASC'} LIMIT ?
  `;
  let rows = db.prepare(sql).all(...args, limit);
  if (desc) rows = rows.reverse();
  if (order === 'desc') rows = rows.slice().reverse();
  return rows.map((r) => hydrate(r, HYDRATE));
}

/** 最近的 N 条（提示词管线用），返回按时间升序。 */
export function recentMessages(db, chatId, n = 12) {
  const rows = db.prepare('SELECT * FROM message WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
    .all(chatId, n);
  return rows.reverse().map((r) => hydrate(r, HYDRATE));
}

export function updateMessage(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM message WHERE id = ?').get(id);
  if (!cur) return null;

  const body = patch.body ?? cur.body;
  return withTx(db, () => {
    db.prepare(`
      UPDATE message SET role = ?, body = ?, raw = ?, state_patch_json = ?, meta_json = ?, character_id = ?, speaker_name = ?
       WHERE id = ?
    `).run(
      patch.role ?? cur.role,
      body,
      patch.raw !== undefined ? patch.raw : cur.raw,
      patch.statePatch !== undefined
        ? (patch.statePatch == null ? null : toJson(patch.statePatch, {}))
        : cur.state_patch_json,
      patch.meta !== undefined ? toJson(patch.meta, {}) : cur.meta_json,
      patch.characterId !== undefined ? patch.characterId : cur.character_id,
      patch.speakerName !== undefined ? String(patch.speakerName ?? '') : (cur.speaker_name ?? ''),
      id,
    );
    if (body !== cur.body) indexMessage(db, { id, chatId: cur.chat_id, body });
    return getMessage(db, id);
  });
}

export function deleteMessage(db, id) {
  const row = db.prepare('SELECT chat_id FROM message WHERE id = ?').get(id);
  if (!row) return false;
  return withTx(db, () => {
    unindexMessage(db, id); // 触发器也会删，这里显式一次，防止触发器被误关
    db.prepare("DELETE FROM embedding WHERE owner_kind = 'message' AND owner_id = ?").run(String(id));
    db.prepare('DELETE FROM message WHERE id = ?').run(id);
    touchChat(db, row.chat_id);
    return true;
  });
}

/**
 * 删掉某个位置之后（含）的消息 —— 编辑历史后重新生成、reroll 都用它。
 * keepId 为 null 时清空整个会话。
 */
export function deleteMessagesAfter(db, chatId, keepId = null) {
  return withTx(db, () => {
    let res;
    if (keepId == null) {
      db.prepare("DELETE FROM embedding WHERE owner_kind = 'message' AND chat_id = ?").run(chatId);
      res = db.prepare('DELETE FROM message WHERE chat_id = ?').run(chatId);
    } else {
      db.prepare(`
        DELETE FROM embedding
         WHERE owner_kind = 'message'
           AND owner_id IN (SELECT CAST(id AS TEXT) FROM message WHERE chat_id = ? AND id > ?)
      `).run(chatId, keepId);
      res = db.prepare('DELETE FROM message WHERE chat_id = ? AND id > ?').run(chatId, keepId);
    }
    touchChat(db, chatId);
    return Number(res.changes);
  });
}

export function countMessages(db, chatId) {
  return db.prepare('SELECT COUNT(*) AS n FROM message WHERE chat_id = ?').get(chatId).n;
}

export function lastMessage(db, chatId) {
  return hydrate(db.prepare('SELECT * FROM message WHERE chat_id = ? ORDER BY id DESC LIMIT 1')
    .get(chatId), HYDRATE);
}

/**
 * 首条用户消息顺手定标题。返回是否改了。
 * 单独拿出来是为了让路由层决定何时调用（例如导入的会话不该被覆盖）。
 */
export function autoTitle(db, chatId, text) {
  return maybeAutoTitle(db, chatId, text);
}

/** 供前端增量渲染：会话里所有消息的轻量列表（不含 raw）。 */
export function listMessageSummaries(db, chatId) {
  return db.prepare(`
    SELECT id, role, body, created_at FROM message WHERE chat_id = ? ORDER BY id
  `).all(chatId);
}
