// 角色卡仓储。card 是完整 chara_card_v3，单一真源；
// name / nickname / tags 是为了列表查询冗余出来的列，写卡时同步。
import {
  now, newId, toJson, hydrate, parseJson,
} from './db.js';
import { blankCard } from '../core/card.js';

/** 空卡骨架（实现在 core/card.js，store 只是转出去，避免两份骨架漂移）。 */
export { blankCard };

/** 从卡里取显示名：data.name 优先，退回 nickname。 */
function cardName(card, fallback = '') {
  const n = card?.data?.name || card?.name;
  return typeof n === 'string' && n.trim() ? n.trim() : fallback;
}

export function createCharacter(db, input = {}) {
  const id = input.id || newId();
  const ts = now();
  const card = input.card ?? blankCard(input.name || '未命名');
  const name = input.name ?? cardName(card, '未命名');
  const tags = input.tags ?? card?.data?.tags ?? [];

  db.prepare(`
    INSERT INTO character (id, world_id, name, nickname, card_json, avatar_path, tags_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.worldId ?? null,
    name,
    input.nickname ?? '',
    toJson(card, {}),
    input.avatarPath ?? null,
    toJson(tags, []),
    ts,
    ts,
  );

  return getCharacter(db, id);
}

export function getCharacter(db, id) {
  if (!id) return null;                       // node:sqlite 拒绝绑定 undefined
  const row = db.prepare('SELECT * FROM character WHERE id = ?').get(id);
  return hydrate(row, { json: { card_json: {}, tags_json: [] } });
}

export function listCharacters(db, { worldId, q, limit = 200, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (worldId !== undefined) {
    where.push(worldId === null ? 'world_id IS NULL' : 'world_id = ?');
    if (worldId !== null) args.push(worldId);
  }
  if (q) {
    where.push('(name LIKE ? OR nickname LIKE ?)');
    args.push(`%${q}%`, `%${q}%`);
  }
  const sql = `
    SELECT c.*, (SELECT COUNT(*) FROM chat WHERE character_id = c.id) AS chat_count
    FROM character c
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY c.updated_at DESC
    LIMIT ? OFFSET ?
  `;
  return db.prepare(sql).all(...args, limit, offset)
    .map((r) => hydrate(r, { json: { card_json: {}, tags_json: [] } }));
}

/**
 * 局部更新。传 card 时同步 name / tags 冗余列。
 * 传 undefined 的字段保持原值；传 null 的字段写成 NULL（仅 world_id / avatar_path 有意义）。
 */
export function updateCharacter(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM character WHERE id = ?').get(id);
  if (!cur) return null;

  const card = patch.card ?? parseJson(cur.card_json, {});
  const name = patch.name
    ?? (patch.card ? cardName(card, cur.name) : cur.name);
  const nickname = patch.nickname ?? cur.nickname;
  const tags = patch.tags ?? (patch.card ? card?.data?.tags ?? [] : parseJson(cur.tags_json, []));
  const worldId = patch.worldId !== undefined ? patch.worldId : cur.world_id;
  const avatarPath = patch.avatarPath !== undefined ? patch.avatarPath : cur.avatar_path;

  db.prepare(`
    UPDATE character
       SET world_id = ?, name = ?, nickname = ?, card_json = ?, avatar_path = ?, tags_json = ?, updated_at = ?
     WHERE id = ?
  `).run(worldId, name, nickname, toJson(card, {}), avatarPath, toJson(tags, []), now(), id);

  return getCharacter(db, id);
}

/** 删除角色；会话 / 消息 / 记忆 / FTS 由 ON DELETE CASCADE + 触发器带走。 */
export function deleteCharacter(db, id) {
  return db.prepare('DELETE FROM character WHERE id = ?').run(id).changes > 0;
}

export function countCharacters(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM character').get().n;
}

// ---------------------------------------------------------------------------
// 世界
// ---------------------------------------------------------------------------
export function createWorld(db, { id, name = '', description = '', lorebook = {} } = {}) {
  const wid = id || newId();
  const ts = now();
  db.prepare('INSERT INTO world (id, name, description, lorebook_json, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run(wid, name, description, toJson(lorebook, {}), ts, ts);
  return getWorld(db, wid);
}

export function getWorld(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM world WHERE id = ?').get(id), { json: { lorebook_json: {} } });
}

export function listWorlds(db) {
  return db.prepare('SELECT * FROM world ORDER BY updated_at DESC').all()
    .map((r) => hydrate(r, { json: { lorebook_json: {} } }));
}

export function updateWorld(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM world WHERE id = ?').get(id);
  if (!cur) return null;
  db.prepare('UPDATE world SET name=?, description=?, lorebook_json=?, updated_at=? WHERE id=?')
    .run(
      patch.name ?? cur.name,
      patch.description ?? cur.description,
      toJson(patch.lorebook ?? parseJson(cur.lorebook_json, {}), {}),
      now(),
      id,
    );
  return getWorld(db, id);
}

export function deleteWorld(db, id) {
  return db.prepare('DELETE FROM world WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------------------
// 玩家 persona
// ---------------------------------------------------------------------------
export function createPersonal(db, { id, name = '', persona = {}, isDefault = false } = {}) {
  const pid = id || newId();
  const ts = now();
  if (isDefault) db.exec('UPDATE personal SET is_default = 0');
  db.prepare('INSERT INTO personal (id, name, persona_json, is_default, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run(pid, name, toJson(persona, {}), isDefault ? 1 : 0, ts, ts);
  return getPersonal(db, pid);
}

export function getPersonal(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM personal WHERE id = ?').get(id), {
    json: { persona_json: {} },
    bool: ['is_default'],
  });
}

export function listPersonals(db) {
  return db.prepare('SELECT * FROM personal ORDER BY is_default DESC, updated_at DESC').all()
    .map((r) => hydrate(r, { json: { persona_json: {} }, bool: ['is_default'] }));
}

export function getDefaultPersonal(db) {
  const row = db.prepare('SELECT id FROM personal WHERE is_default = 1 LIMIT 1').get();
  return row ? getPersonal(db, row.id) : null;
}

export function updatePersonal(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM personal WHERE id = ?').get(id);
  if (!cur) return null;
  if (patch.isDefault) db.exec('UPDATE personal SET is_default = 0');
  db.prepare('UPDATE personal SET name=?, persona_json=?, is_default=?, updated_at=? WHERE id=?')
    .run(
      patch.name ?? cur.name,
      toJson(patch.persona ?? parseJson(cur.persona_json, {}), {}),
      patch.isDefault === undefined ? cur.is_default : (patch.isDefault ? 1 : 0),
      now(),
      id,
    );
  return getPersonal(db, id);
}

export function deletePersonal(db, id) {
  return db.prepare('DELETE FROM personal WHERE id = ?').run(id).changes > 0;
}
