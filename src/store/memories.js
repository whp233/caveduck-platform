// 分层记忆仓储。
//
// kind 的语义（对应原站 section-* 那 14 层里的核心几层）：
//   summary         滚动摘要的历史快照（当前生效的那份在 chat.summary）
//   key_moment      关键剧情节点，一句话一条，参与压缩（可被合并）
//   locked_note     用户手钉，**永不参与压缩**，提示词里原样注入
//   fact            结构化事实 KV，直接进提示词，不做摘要
//   character_state 角色状态快照（情绪 / 关系 / 位置），按角色名存
//
// 与 chat.summary 的边界：摘要正文只存一处（chat.summary），
// memory 里 kind='summary' 是归档，用于「看这轮压缩发生过什么」，不参与拼装。
import {
  now, toJson, hydrate, parseJson, withTx,
} from './db.js';

export const MEMORY_KINDS = ['summary', 'key_moment', 'locked_note', 'fact', 'character_state'];

/** 会被摘要压缩吞掉的层（locked_note / fact 不在其中）。 */
export const COMPRESSIBLE_KINDS = ['summary', 'key_moment', 'character_state'];

function assertKind(kind) {
  if (!MEMORY_KINDS.includes(kind)) throw new Error(`未知记忆类型: ${kind}`);
}

export function addMemory(db, {
  chatId, kind, content = '', pinned = false, meta = {},
} = {}) {
  assertKind(kind);
  if (!chatId) throw new Error('addMemory 需要 chatId');
  const res = db.prepare(`
    INSERT INTO memory (chat_id, kind, content, pinned, meta_json, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(chatId, kind, content, pinned ? 1 : 0, toJson(meta, {}), now());
  return getMemory(db, Number(res.lastInsertRowid));
}

export function getMemory(db, id) {
  return hydrate(db.prepare('SELECT * FROM memory WHERE id = ?').get(id), {
    json: { meta_json: {} },
    bool: ['pinned'],
  });
}

export function listMemories(db, chatId, { kind, kinds, pinnedOnly = false, limit = 500 } = {}) {
  const where = ['chat_id = ?'];
  const args = [chatId];
  if (kind) { where.push('kind = ?'); args.push(kind); }
  if (kinds?.length) {
    where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
    args.push(...kinds);
  }
  if (pinnedOnly) where.push('pinned = 1');

  return db.prepare(`
    SELECT * FROM memory WHERE ${where.join(' AND ')} ORDER BY created_at, id LIMIT ?
  `).all(...args, limit).map((r) => hydrate(r, { json: { meta_json: {} }, bool: ['pinned'] }));
}

export function updateMemory(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM memory WHERE id = ?').get(id);
  if (!cur) return null;
  if (patch.kind) assertKind(patch.kind);
  db.prepare('UPDATE memory SET kind = ?, content = ?, pinned = ?, meta_json = ? WHERE id = ?')
    .run(
      patch.kind ?? cur.kind,
      patch.content ?? cur.content,
      patch.pinned === undefined ? cur.pinned : (patch.pinned ? 1 : 0),
      patch.meta !== undefined ? toJson(patch.meta, {}) : cur.meta_json,
      id,
    );
  return getMemory(db, id);
}

export function deleteMemory(db, id) {
  return withTx(db, () => {
    db.prepare("DELETE FROM embedding WHERE owner_kind = 'memory' AND owner_id = ?").run(String(id));
    return db.prepare('DELETE FROM memory WHERE id = ?').run(id).changes > 0;
  });
}

export function clearKind(db, chatId, kind) {
  assertKind(kind);
  return withTx(db, () => {
    db.prepare(`
      DELETE FROM embedding
       WHERE owner_kind = 'memory'
         AND owner_id IN (SELECT CAST(id AS TEXT) FROM memory WHERE chat_id = ? AND kind = ?)
    `).run(chatId, kind);
    return Number(db.prepare('DELETE FROM memory WHERE chat_id = ? AND kind = ?').run(chatId, kind).changes);
  });
}

// ---------------------------------------------------------------------------
// 结构化事实：upsert 语义，同 key 覆盖
// ---------------------------------------------------------------------------
export function upsertFact(db, chatId, key, value, meta = {}) {
  if (!key) throw new Error('upsertFact 需要 key');
  const existing = db.prepare(`
    SELECT id FROM memory
     WHERE chat_id = ? AND kind = 'fact' AND json_extract(meta_json, '$.key') = ?
     LIMIT 1
  `).get(chatId, key);

  if (existing) {
    db.prepare('UPDATE memory SET content = ?, meta_json = ? WHERE id = ?')
      .run(String(value ?? ''), toJson({ ...meta, key }, {}), existing.id);
    return getMemory(db, existing.id);
  }
  return addMemory(db, {
    chatId, kind: 'fact', content: String(value ?? ''), meta: { ...meta, key },
  });
}

/** key -> value 的纯对象，可直接塞进提示词段。 */
export function factsMap(db, chatId) {
  const rows = db.prepare("SELECT content, meta_json FROM memory WHERE chat_id = ? AND kind = 'fact'")
    .all(chatId);
  const out = {};
  for (const r of rows) {
    const key = parseJson(r.meta_json, {}).key;
    if (key) out[key] = r.content;
  }
  return out;
}

/** 返回全部 fact（包含手动添加但无 key 的条目），供提示词拼装使用。 */
export function listFacts(db, chatId) {
  const rows = db.prepare("SELECT id, content, pinned, meta_json FROM memory WHERE chat_id = ? AND kind = 'fact' ORDER BY created_at, id")
    .all(chatId);
  return rows.map((r) => ({
    id: r.id,
    key: String(parseJson(r.meta_json, {}).key ?? '').trim(),
    content: r.content,
    pinned: !!r.pinned,
  }));
}

// ---------------------------------------------------------------------------
// 提示词视野：一次取出所有「常驻」记忆
// ---------------------------------------------------------------------------
export function memoryBundle(db, chatId) {
  const rows = listMemories(db, chatId);
  const by = (k) => rows.filter((r) => r.kind === k);
  return {
    lockedNotes: by('locked_note').map((r) => r.content).filter(Boolean),
    facts: factsMap(db, chatId),
    factList: listFacts(db, chatId),
    characterStates: by('character_state'),
    keyMoments: by('key_moment'),
    pinned: rows.filter((r) => r.pinned),
  };
}

/**
 * 压缩后归档：把本轮摘要写进 memory，并同步 chat.summary。
 * keepKeyMoments=false 时清空本轮的 key_moment（它们已经进了摘要）。
 */
export function rotateSummary(db, chatId, summary, { archive = true, dropKeyMoments = true, compactedThroughId = null } = {}) {
  return withTx(db, () => {
    if (archive && summary) {
      const meta = Number.isFinite(Number(compactedThroughId)) && Number(compactedThroughId) > 0
        ? { compactedThroughId: Number(compactedThroughId) }
        : {};
      db.prepare(`
        INSERT INTO memory (chat_id, kind, content, pinned, meta_json, created_at)
        VALUES (?, 'summary', ?, 0, ?, ?)
      `).run(chatId, summary, toJson(meta, {}), now());
    }
    db.prepare('UPDATE chat SET summary = ?, updated_at = ? WHERE id = ?')
      .run(summary, now(), chatId);
    if (dropKeyMoments) {
      db.prepare("DELETE FROM memory WHERE chat_id = ? AND kind = 'key_moment' AND pinned = 0")
        .run(chatId);
    }
    return summary;
  });
}

export function memoryCounts(db, chatId) {
  const rows = db.prepare('SELECT kind, COUNT(*) AS n FROM memory WHERE chat_id = ? GROUP BY kind')
    .all(chatId);
  const out = Object.fromEntries(MEMORY_KINDS.map((k) => [k, 0]));
  for (const r of rows) out[r.kind] = r.n;
  return out;
}
