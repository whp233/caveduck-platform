// 会话仓储。
//
// 两处 JSON 的语义要分清：
//   state_json  —— 状态栏变量（累积值，模型每轮只给增量，这里合并）
//   settings_json —— 本会话的模型 / 温度 / 长度等覆盖项（缺省时回落到全局设置）
// summary 是「滚动摘要」的唯一真源（提示词管线直接读这列）；
// memory 表里 kind='summary' 的行是历史快照归档，不参与拼装。
import {
  now, newId, toJson, hydrate, parseJson,
} from './db.js';

function titleFrom(text = '') {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > 30 ? `${t.slice(0, 30)}…` : t || '新会话';
}

export function createChat(db, {
  id, characterId, personalId = null, title = '', state = {},
  summary = '', settings = {}, pinned = false,
} = {}) {
  if (!characterId) throw new Error('createChat 需要 characterId');
  const cid = id || newId();
  const ts = now();
  db.prepare(`
    INSERT INTO chat (id, character_id, personal_id, title, state_json, summary, settings_json, pinned, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(
    cid, characterId, personalId, title || '新会话',
    toJson(state, {}), summary, toJson(settings, {}), pinned ? 1 : 0, ts, ts,
  );
  return getChat(db, cid);
}

export function getChat(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM chat WHERE id = ?').get(id), {
    json: { state_json: {}, settings_json: {} },
    bool: ['pinned'],
  });
}

export function listChats(db, { characterId, pinned, limit = 100, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (characterId) { where.push('character_id = ?'); args.push(characterId); }
  if (pinned !== undefined) { where.push('pinned = ?'); args.push(pinned ? 1 : 0); }

  const sql = `
    SELECT c.*,
           (SELECT COUNT(*) FROM message WHERE chat_id = c.id) AS message_count,
           (SELECT MAX(created_at) FROM message WHERE chat_id = c.id) AS last_message_at
      FROM chat c
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY c.pinned DESC, c.updated_at DESC
     LIMIT ? OFFSET ?
  `;
  return db.prepare(sql).all(...args, limit, offset)
    .map((r) => hydrate(r, { json: { state_json: {}, settings_json: {} }, bool: ['pinned'] }));
}

export function updateChat(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM chat WHERE id = ?').get(id);
  if (!cur) return null;

  const state = patch.state !== undefined ? patch.state : parseJson(cur.state_json, {});
  const settings = patch.settings !== undefined ? patch.settings : parseJson(cur.settings_json, {});
  const personalId = patch.personalId !== undefined ? patch.personalId : cur.personal_id;

  db.prepare(`
    UPDATE chat
       SET personal_id = ?, title = ?, state_json = ?, summary = ?, settings_json = ?, pinned = ?, updated_at = ?
     WHERE id = ?
  `).run(
    personalId,
    patch.title ?? cur.title,
    toJson(state, {}),
    patch.summary ?? cur.summary,
    toJson(settings, {}),
    patch.pinned === undefined ? cur.pinned : (patch.pinned ? 1 : 0),
    now(),
    id,
  );
  return getChat(db, id);
}

/**
 * 合并状态增量。undefined / null 值跳过，避免模型把已有字段抹成空。
 * 校验（时间不回退、AFF 上下限）在 core/state.js，本层只负责存。
 */
export function mergeChatState(db, id, patch = {}) {
  const cur = db.prepare('SELECT state_json FROM chat WHERE id = ?').get(id);
  if (!cur) return null;
  const state = parseJson(cur.state_json, {});
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) continue;
    state[k] = v;
  }
  db.prepare('UPDATE chat SET state_json = ?, updated_at = ? WHERE id = ?')
    .run(toJson(state, {}), now(), id);
  return getChat(db, id);
}

export function setChatSummary(db, id, summary = '') {
  return updateChat(db, id, { summary });
}

export function renameChat(db, id, title) {
  return updateChat(db, id, { title: title || '新会话' });
}

export function pinChat(db, id, pinned = true) {
  return updateChat(db, id, { pinned });
}

/** 只更新 updated_at（新消息落库后调用，让会话列表浮上来）。 */
export function touchChat(db, id, ts = now()) {
  db.prepare('UPDATE chat SET updated_at = ? WHERE id = ?').run(ts, id);
}

/** 首条用户消息用作会话标题（标题仍是默认值时）。 */
export function maybeAutoTitle(db, id, text) {
  const cur = db.prepare('SELECT title FROM chat WHERE id = ?').get(id);
  if (!cur || cur.title !== '新会话') return false;
  db.prepare('UPDATE chat SET title = ? WHERE id = ?').run(titleFrom(text), id);
  return true;
}

/** 删除会话；消息 / 记忆 / FTS 由 CASCADE + 触发器带走。 */
export function deleteChat(db, id) {
  return db.prepare('DELETE FROM chat WHERE id = ?').run(id).changes > 0;
}
