// 数据层入口：连接、迁移、事务、通用小工具。
//
// 设计约束：
//   1. 零依赖 —— 只用 node:sqlite（Node 24 内置）。
//   2. 迁移用 PRAGMA user_version 递增，MIGRATIONS 只追加、不改历史条目。
//   3. 所有 store 模块接收 db 作为第一个参数，不持有全局连接（测试可开多个库）。
//   4. 时间统一用 Date.now() 毫秒整数，跨模块可比。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_DB_PATH = process.env.CAVEDUCK_DB
  || path.join(import.meta.dirname, '..', '..', 'data', 'platform.db');

// ---------------------------------------------------------------------------
// 迁移表：只追加。改动已有条目的 SQL 会让老库静默错位。
// ---------------------------------------------------------------------------
export const MIGRATIONS = [
  {
    version: 1,
    name: 'init',
    up: `
      -- 世界设定：独立实体，可挂多张卡（原站 world-scenario 同名概念）
      CREATE TABLE world (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL DEFAULT '',
        description   TEXT NOT NULL DEFAULT '',
        lorebook_json TEXT NOT NULL DEFAULT '{}',
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );

      -- 玩家 persona：可多套，默认一套
      CREATE TABLE personal (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL DEFAULT '',
        persona_json TEXT NOT NULL DEFAULT '{}',
        is_default   INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      -- 角色卡：card_json 是完整 chara_card_v3，单一真源
      CREATE TABLE character (
        id          TEXT PRIMARY KEY,
        world_id    TEXT REFERENCES world(id) ON DELETE SET NULL,
        name        TEXT NOT NULL DEFAULT '',
        nickname    TEXT NOT NULL DEFAULT '',
        card_json   TEXT NOT NULL,
        avatar_path TEXT,
        tags_json   TEXT NOT NULL DEFAULT '[]',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_character_world   ON character(world_id);
      CREATE INDEX idx_character_updated ON character(updated_at DESC);

      -- 会话
      CREATE TABLE chat (
        id            TEXT PRIMARY KEY,
        character_id  TEXT NOT NULL REFERENCES character(id) ON DELETE CASCADE,
        personal_id   TEXT REFERENCES personal(id) ON DELETE SET NULL,
        title         TEXT NOT NULL DEFAULT '',
        state_json    TEXT NOT NULL DEFAULT '{}',
        summary       TEXT NOT NULL DEFAULT '',
        settings_json TEXT NOT NULL DEFAULT '{}',
        pinned        INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX idx_chat_character ON chat(character_id, pinned DESC, updated_at DESC);

      -- 消息：raw 存原始输出（含状态块），body 存剥离后的正文
      CREATE TABLE message (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id          TEXT NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
        role             TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        body             TEXT NOT NULL DEFAULT '',
        raw              TEXT,
        state_patch_json TEXT,
        meta_json        TEXT NOT NULL DEFAULT '{}',
        created_at       INTEGER NOT NULL
      );
      CREATE INDEX idx_message_chat ON message(chat_id, id);

      -- 分层记忆：summary / key_moment / locked_note / fact / character_state
      CREATE TABLE memory (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id     TEXT NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
        kind        TEXT NOT NULL CHECK (kind IN
                      ('summary', 'key_moment', 'locked_note', 'fact', 'character_state')),
        content     TEXT NOT NULL DEFAULT '',
        pinned      INTEGER NOT NULL DEFAULT 0,
        meta_json   TEXT NOT NULL DEFAULT '{}',
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_memory_chat_kind ON memory(chat_id, kind, created_at);

      -- 全文索引。rowid 与 message.id 一一对应，删除靠触发器同步。
      -- 写入内容由 search.js 逐字切分（unicode61 不切中文）。
      CREATE VIRTUAL TABLE message_fts USING fts5(
        body,
        chat_id UNINDEXED,
        tokenize = 'unicode61'
      );

      CREATE TRIGGER message_fts_delete AFTER DELETE ON message BEGIN
        DELETE FROM message_fts WHERE rowid = old.id;
      END;
    `,
  },
  {
    // M4：记忆压缩的进度标记。
    // compacted_through_id 之前的消息已经进了摘要，不再重复压缩；
    // 消息本身永不删除（可回看、可检索），只是不再进「本轮提示词」。
    version: 2,
    name: 'memory-compaction',
    up: `
      ALTER TABLE chat ADD COLUMN compacted_through_id INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE chat ADD COLUMN compacted_at INTEGER;
      CREATE INDEX idx_chat_compacted ON chat(compacted_through_id);
    `,
  },
  {
    // M11：向量索引（语义召回）。
    // 消息与记忆共用一张表，靠 owner_kind 区分；model 参与主键，换模型不丢旧索引。
    // 不挂外键：消息删除由 store 层显式清理（见 deleteEmbeddingsForChat），
    // 避免 embedding 表被级联删除拖着一起扫。
    version: 3,
    name: 'vector-index',
    up: `
      CREATE TABLE embedding (
        owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('message', 'memory')),
        owner_id    TEXT NOT NULL,
        chat_id     TEXT,
        model       TEXT NOT NULL,
        dim         INTEGER NOT NULL DEFAULT 0,
        vec         BLOB NOT NULL,
        text_hash   TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (owner_kind, owner_id, model)
      );
      CREATE INDEX idx_embedding_chat  ON embedding(chat_id, owner_kind, model);
      CREATE INDEX idx_embedding_model ON embedding(model, created_at);
    `,
  },
  {
    // M14：扩展向量索引类型，支持世界书条目（lore）语义召回。
    version: 4,
    name: 'vector-lore',
    up: `
      CREATE TABLE embedding_v4 (
        owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('message', 'memory', 'lore')),
        owner_id    TEXT NOT NULL,
        chat_id     TEXT,
        model       TEXT NOT NULL,
        dim         INTEGER NOT NULL DEFAULT 0,
        vec         BLOB NOT NULL,
        text_hash   TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (owner_kind, owner_id, model)
      );
      INSERT INTO embedding_v4 (owner_kind, owner_id, chat_id, model, dim, vec, text_hash, created_at)
        SELECT owner_kind, owner_id, chat_id, model, dim, vec, text_hash, created_at FROM embedding;
      DROP TABLE embedding;
      ALTER TABLE embedding_v4 RENAME TO embedding;
      CREATE INDEX idx_embedding_chat  ON embedding(chat_id, owner_kind, model);
      CREATE INDEX idx_embedding_model ON embedding(model, created_at);
    `,
  },
  {
    // M15：群聊成员 / 说话人字段 / ST 对话预设 / 快捷回复 / 持久变量 / MCP 服务 / JS 插件。
    version: 5,
    name: 'm15-suite',
    up: `
      ALTER TABLE chat ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE chat ADD COLUMN group_mode TEXT NOT NULL DEFAULT 'natural';
      ALTER TABLE message ADD COLUMN character_id TEXT REFERENCES character(id) ON DELETE SET NULL;
      ALTER TABLE message ADD COLUMN speaker_name TEXT NOT NULL DEFAULT '';

      CREATE TABLE chat_member (
        chat_id       TEXT NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
        character_id  TEXT NOT NULL REFERENCES character(id) ON DELETE CASCADE,
        sort_order    INTEGER NOT NULL DEFAULT 0,
        muted         INTEGER NOT NULL DEFAULT 0,
        talkativeness REAL NOT NULL DEFAULT 0.5,
        role_note     TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL,
        PRIMARY KEY (chat_id, character_id)
      );
      CREATE INDEX idx_chat_member_chat ON chat_member(chat_id, sort_order);

      CREATE TABLE prompt_preset (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        preset_json TEXT NOT NULL DEFAULT '{}',
        is_default  INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      CREATE TABLE quick_reply (
        id         TEXT PRIMARY KEY,
        label      TEXT NOT NULL DEFAULT '',
        command    TEXT NOT NULL DEFAULT '',
        content    TEXT NOT NULL DEFAULT '',
        scope      TEXT NOT NULL DEFAULT 'global',
        sort_order INTEGER NOT NULL DEFAULT 0,
        auto_send  INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_quick_reply_order ON quick_reply(sort_order, created_at);

      CREATE TABLE variable (
        scope      TEXT NOT NULL DEFAULT 'global',
        key        TEXT NOT NULL,
        value_json TEXT NOT NULL DEFAULT '""',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );

      CREATE TABLE mcp_server (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL DEFAULT '',
        transport    TEXT NOT NULL CHECK (transport IN ('stdio', 'http')),
        command      TEXT NOT NULL DEFAULT '',
        args_json    TEXT NOT NULL DEFAULT '[]',
        env_json     TEXT NOT NULL DEFAULT '{}',
        url          TEXT NOT NULL DEFAULT '',
        headers_json TEXT NOT NULL DEFAULT '{}',
        enabled      INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      CREATE TABLE plugin (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL DEFAULT '',
        version          TEXT NOT NULL DEFAULT '1.0.0',
        description      TEXT NOT NULL DEFAULT '',
        code             TEXT NOT NULL DEFAULT '',
        permissions_json TEXT NOT NULL DEFAULT '[]',
        enabled          INTEGER NOT NULL DEFAULT 1,
        config_json      TEXT NOT NULL DEFAULT '{}',
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );
    `,
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// ---------------------------------------------------------------------------
// 连接
// ---------------------------------------------------------------------------
/**
 * 打开（必要时创建）数据库并迁移到最新版本。
 * @param {{file?: string, memory?: boolean, readonly?: boolean}} [opts]
 */
export function openDb(opts = {}) {
  const memory = opts.memory === true;
  const file = memory ? ':memory:' : path.resolve(opts.file || DEFAULT_DB_PATH);

  if (!memory) fs.mkdirSync(path.dirname(file), { recursive: true });

  const db = new DatabaseSync(file, { readOnly: opts.readonly === true });

  if (!memory && opts.readonly !== true) {
    db.exec('PRAGMA journal_mode = WAL');
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  if (!memory) db.exec('PRAGMA synchronous = NORMAL');

  if (opts.readonly !== true) migrate(db);

  db.__file = file;
  return db;
}

/** 按 user_version 补齐迁移，整体包在一个事务里。 */
export function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > LATEST_VERSION) {
    throw new Error(
      `数据库版本 ${current} 高于代码支持的 ${LATEST_VERSION}：这个库被更新的代码打开过，拒绝降级写入。`,
    );
  }
  if (current === LATEST_VERSION) return { from: current, to: current, applied: [] };

  const applied = [];
  withTx(db, () => {
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      db.exec(m.up);
      db.exec(`PRAGMA user_version = ${m.version}`);
      applied.push(m.version);
    }
  });
  return { from: current, to: LATEST_VERSION, applied };
}

/** 事务包装。可嵌套：外层 BEGIN，内层 SAVEPOINT。回调抛错则回滚并重新抛出。 */
export function withTx(db, fn) {
  const depth = db.__txDepth || 0;
  const sp = `sp_${depth}`;
  // 用 db.isTransaction 判断真实状态：调用方可能自己开了 BEGIN（批量导入）
  const nested = db.isTransaction === true;

  if (nested) db.exec(`SAVEPOINT ${sp}`);
  else db.exec('BEGIN');
  db.__txDepth = depth + 1;

  try {
    const out = fn();
    if (nested) db.exec(`RELEASE ${sp}`);
    else db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      if (nested) db.exec(`ROLLBACK TO ${sp}`);
      else db.exec('ROLLBACK');
    } catch { /* 已被外层回滚 */ }
    throw err;
  } finally {
    db.__txDepth = depth;
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
export const now = () => Date.now();
export const newId = () => randomUUID();
export const sqlBool = (v) => (v ? 1 : 0);

export function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try {
    const v = JSON.parse(text);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

export const toJson = (v, fallback = {}) =>
  typeof v === 'string' ? v : JSON.stringify(v ?? fallback);

/** 取一行，附带若干 JSON 列的解析结果。 */
export function hydrate(row, { json = {}, bool = [] } = {}) {
  if (!row) return null;
  const out = { ...row };
  for (const [key, fallback] of Object.entries(json)) {
    out[key.replace(/_json$/, '')] = parseJson(out[key], fallback);
  }
  for (const key of bool) out[key] = !!out[key];
  return out;
}

/** 数据库不存在时给一句人话，别让上层看到 SQLITE_CANTOPEN。 */
export function assertReady(db) {
  const v = db.prepare('PRAGMA user_version').get().user_version;
  if (v !== LATEST_VERSION) {
    throw new Error(`数据库未迁移到最新版本（当前 ${v}，需要 ${LATEST_VERSION}）`);
  }
}
