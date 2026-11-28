// 会话与群成员仓储。
//
// 两处 JSON 的语义要分清：
//   state_json    —— 状态栏变量（累积值，模型每轮只给增量，这里合并）
//   settings_json —— 本会话的模型 / 温度 / 长度等覆盖项（缺省时回落到全局设置）
// summary 是「滚动摘要」的唯一真源（提示词管线直接读这列）；
// memory 表里 kind='summary' 的行是历史快照归档，不参与拼装。
import {
  now, newId, toJson, hydrate, parseJson, withTx, sqlBool,
} from './db.js';

export const GROUP_MODES = ['natural', 'all', 'manual', 'smart'];

const CHAT_HYDRATE = {
  json: { state_json: {}, settings_json: {} },
  bool: ['pinned', 'is_group'],
};

function titleFrom(text = '') {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > 30 ? `${t.slice(0, 30)}…` : t || '新会话';
}

export function createChat(db, {
  id, characterId, characterIds = null, personalId = null, title = '', state = {},
  summary = '', settings = {}, pinned = false, isGroup = false, groupMode = 'natural', members = null,
} = {}) {
  const rawList = Array.isArray(characterIds) && characterIds.length
    ? characterIds
    : (Array.isArray(members) && members.length ? members.map((m) => (typeof m === 'string' ? m : m.characterId)) : null);
  const memberIds = rawList ? [...new Set(rawList.filter(Boolean))] : (characterId ? [characterId] : []);
  const primaryId = characterId || memberIds[0];
  if (!primaryId) throw new Error('createChat 需要 characterId');

  const cid = id || newId();
  const ts = now();
  const groupFlag = isGroup || memberIds.length > 1;
  const mode = GROUP_MODES.includes(groupMode) ? groupMode : 'natural';

  return withTx(db, () => {
    db.prepare(`
      INSERT INTO chat (id, character_id, personal_id, title, state_json, summary, settings_json, pinned, is_group, group_mode, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      cid, primaryId, personalId, title || (groupFlag ? '新群聊' : '新会话'),
      toJson(state, {}), summary, toJson(settings, {}), pinned ? 1 : 0,
      groupFlag ? 1 : 0, mode, ts, ts,
    );

    if (groupFlag) {
      const insertMember = db.prepare(`
        INSERT OR IGNORE INTO chat_member (chat_id, character_id, sort_order, muted, talkativeness, role_note, created_at)
        VALUES (?,?,?,?,?,?,?)
      `);
      const memberMeta = Array.isArray(members) ? members : memberIds.map((cId) => ({ characterId: cId }));
      memberMeta.forEach((m, idx) => {
        const mid = typeof m === 'string' ? m : m?.characterId;
        if (!mid) return;
        const talk = Number.isFinite(Number(m?.talkativeness)) ? Math.min(1, Math.max(0, Number(m.talkativeness))) : 0.5;
        insertMember.run(
          cid, mid, Number.isFinite(Number(m?.sortOrder)) ? Number(m.sortOrder) : idx,
          m?.muted ? 1 : 0, talk, String(m?.roleNote ?? ''), ts,
        );
      });
    }
    return getChat(db, cid);
  });
}

export function getChat(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM chat WHERE id = ?').get(id), CHAT_HYDRATE);
}

export function listChats(db, { characterId, pinned, isGroup, q, limit = 100, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (characterId) {
    where.push('(c.character_id = ? OR EXISTS (SELECT 1 FROM chat_member cm WHERE cm.chat_id = c.id AND cm.character_id = ?))');
    args.push(characterId, characterId);
  }
  if (pinned !== undefined && pinned !== null && pinned !== '') {
    where.push('c.pinned = ?');
    args.push(pinned ? 1 : 0);
  }
  if (isGroup !== undefined && isGroup !== null && isGroup !== '') {
    where.push('c.is_group = ?');
    args.push(isGroup ? 1 : 0);
  }
  if (q && String(q).trim()) {
    const pat = `%${String(q).trim()}%`;
    where.push('(c.title LIKE ? OR c.summary LIKE ? OR ch.name LIKE ?)');
    args.push(pat, pat, pat);
  }

  const sql = `
    SELECT c.*,
           ch.name AS character_name,
           ch.avatar_path AS character_avatar_path,
           (SELECT COUNT(*) FROM chat_member WHERE chat_id = c.id) AS member_count,
           (SELECT COUNT(*) FROM message WHERE chat_id = c.id) AS message_count,
           (SELECT MAX(created_at) FROM message WHERE chat_id = c.id) AS last_message_at,
           (SELECT body FROM message WHERE chat_id = c.id ORDER BY id DESC LIMIT 1) AS last_message_body
      FROM chat c
      LEFT JOIN character ch ON ch.id = c.character_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY c.pinned DESC, c.updated_at DESC
     LIMIT ? OFFSET ?
  `;
  return db.prepare(sql).all(...args, limit, offset)
    .map((r) => hydrate(r, CHAT_HYDRATE));
}

export function updateChat(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM chat WHERE id = ?').get(id);
  if (!cur) return null;

  const state = patch.state !== undefined ? patch.state : parseJson(cur.state_json, {});
  const settings = patch.settings !== undefined ? patch.settings : parseJson(cur.settings_json, {});
  const personalId = patch.personalId !== undefined ? patch.personalId : cur.personal_id;
  const characterId = patch.characterId !== undefined ? patch.characterId : cur.character_id;
  const isGroup = patch.isGroup === undefined ? cur.is_group : sqlBool(patch.isGroup);
  const groupMode = patch.groupMode !== undefined && GROUP_MODES.includes(patch.groupMode)
    ? patch.groupMode
    : (cur.group_mode || 'natural');

  db.prepare(`
    UPDATE chat
       SET character_id = ?, personal_id = ?, title = ?, state_json = ?, summary = ?,
           settings_json = ?, pinned = ?, is_group = ?, group_mode = ?, updated_at = ?
     WHERE id = ?
  `).run(
    characterId,
    personalId,
    patch.title ?? cur.title,
    toJson(state, {}),
    patch.summary ?? cur.summary,
    toJson(settings, {}),
    patch.pinned === undefined ? cur.pinned : (patch.pinned ? 1 : 0),
    isGroup,
    groupMode,
    now(),
    id,
  );
  return getChat(db, id);
}

// ---------------------------------------------------------------------------
// 群成员管理
// ---------------------------------------------------------------------------
export function listChatMembers(db, chatId) {
  return db.prepare(`
    SELECT cm.*, ch.name AS character_name, ch.nickname AS character_nickname, ch.avatar_path
      FROM chat_member cm
      JOIN character ch ON ch.id = cm.character_id
     WHERE cm.chat_id = ?
     ORDER BY cm.sort_order ASC, cm.created_at ASC
  `).all(chatId).map((r) => ({
    chatId: r.chat_id,
    characterId: r.character_id,
    name: r.character_name,
    nickname: r.character_nickname ?? '',
    avatarPath: r.avatar_path ?? null,
    sortOrder: Number(r.sort_order ?? 0),
    muted: !!r.muted,
    talkativeness: Number(r.talkativeness ?? 0.5),
    roleNote: r.role_note ?? '',
    createdAt: r.created_at,
  }));
}

export function addChatMember(db, chatId, {
  characterId, sortOrder, muted = false, talkativeness = 0.5, roleNote = '',
} = {}) {
  if (!chatId || !characterId) throw new Error('addChatMember 需要 chatId 和 characterId');
  const cur = getChat(db, chatId);
  if (!cur) return null;
  const existing = db.prepare('SELECT 1 FROM chat_member WHERE chat_id = ? AND character_id = ?').get(chatId, characterId);
  const ts = now();

  return withTx(db, () => {
    // 原本是单聊时，升级成群聊前先把主角色补进成员表
    if (!cur.is_group && db.prepare('SELECT COUNT(*) AS n FROM chat_member WHERE chat_id = ?').get(chatId).n === 0) {
      db.prepare(`
        INSERT OR IGNORE INTO chat_member (chat_id, character_id, sort_order, muted, talkativeness, role_note, created_at)
        VALUES (?, ?, 0, 0, 0.5, '', ?)
      `).run(chatId, cur.character_id, cur.created_at || ts);
    }
    if (!existing) {
      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM chat_member WHERE chat_id = ?').get(chatId).m;
      const talk = Math.min(1, Math.max(0, Number(talkativeness) || 0.5));
      db.prepare(`
        INSERT INTO chat_member (chat_id, character_id, sort_order, muted, talkativeness, role_note, created_at)
        VALUES (?,?,?,?,?,?,?)
      `).run(
        chatId, characterId,
        Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : maxOrder + 1,
        sqlBool(muted), talk, String(roleNote || ''), ts,
      );
    }
    db.prepare('UPDATE chat SET is_group = 1, updated_at = ? WHERE id = ?').run(ts, chatId);
    return listChatMembers(db, chatId);
  });
}

export function updateChatMember(db, chatId, characterId, patch = {}) {
  const cur = db.prepare('SELECT * FROM chat_member WHERE chat_id = ? AND character_id = ?').get(chatId, characterId);
  if (!cur) return null;
  const talk = patch.talkativeness !== undefined
    ? Math.min(1, Math.max(0, Number(patch.talkativeness) || 0))
    : cur.talkativeness;
  db.prepare(`
    UPDATE chat_member
       SET sort_order = ?, muted = ?, talkativeness = ?, role_note = ?
     WHERE chat_id = ? AND character_id = ?
  `).run(
    patch.sortOrder !== undefined ? Number(patch.sortOrder) : cur.sort_order,
    patch.muted === undefined ? cur.muted : sqlBool(patch.muted),
    talk,
    patch.roleNote !== undefined ? String(patch.roleNote ?? '') : cur.role_note,
    chatId,
    characterId,
  );
  return listChatMembers(db, chatId);
}

export function removeChatMember(db, chatId, characterId) {
  const chat = getChat(db, chatId);
  if (!chat) return null;
  const members = listChatMembers(db, chatId);
  if (!members.some((m) => m.characterId === characterId)) return null;
  if (members.length <= 1) {
    throw Object.assign(new Error('群聊至少需要保留 1 名角色'), { status: 400 });
  }
  return withTx(db, () => {
    db.prepare('DELETE FROM chat_member WHERE chat_id = ? AND character_id = ?').run(chatId, characterId);
    const remaining = listChatMembers(db, chatId);
    const patch = {};
    if (chat.character_id === characterId && remaining[0]) {
      patch.characterId = remaining[0].characterId;
    }
    if (remaining.length <= 1) patch.isGroup = false;
    updateChat(db, chatId, patch);
    return remaining;
  });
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
  if (!cur || (cur.title !== '新会话' && cur.title !== '新群聊')) return false;
  db.prepare('UPDATE chat SET title = ? WHERE id = ?').run(titleFrom(text), id);
  return true;
}

/** 删除会话；消息 / 记忆 / FTS 由 CASCADE + 触发器带走。 */
export function deleteChat(db, id) {
  return db.prepare('DELETE FROM chat WHERE id = ?').run(id).changes > 0;
}
