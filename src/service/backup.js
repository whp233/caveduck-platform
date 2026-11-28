// 应用内完整备份与恢复（零依赖 zip）。
//
// 备份包包含：
//   - manifest.json      版本与校验信息
//   - platform.db        VACUUM INTO 生成的一致性 SQLite 快照
//   - assets/*           角色立绘等静态资源
//   - settings.json      （可选，includeSecrets=true 时包含，含 API key）
//   - platform-auth.json （可选，includeSecrets=true 时包含，含平台 Cookie）
//
// 恢复时使用 ATTACH DATABASE + 单事务全量替换表内容，避免 Windows 下替换正在打开的 .db 文件句柄报错，
// 且任何一步校验失败都会回滚，不留半截数据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeZip, readZipEntries } from '../core/charx.js';
import { openDb, withTx } from '../store/db.js';
import { reindexAll } from '../store/search.js';

export const BACKUP_TYPE = 'caveduck-backup';
const ALREADY_COMPRESSED = /\.(png|jpe?g|webp|gif|avif|zip)$/i;

function listFilesRec(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRec(full, rel));
    else if (entry.isFile()) out.push({ rel, full });
  }
  return out;
}

function safeSubpath(root, rel) {
  const clean = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes(':')) return null;
  const abs = path.resolve(root, clean);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

/** 打包完整备份为 zip Buffer。 */
export function exportBackupZip({ db, dataDir, includeSecrets = false } = {}) {
  if (!db) throw new Error('exportBackupZip 需要 db');
  if (!dataDir) throw new Error('exportBackupZip 需要 dataDir');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-bak-'));
  const snapFile = path.join(tmpDir, 'platform.db');
  try {
    const escaped = snapFile.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    const dbBuf = fs.readFileSync(snapFile);

    const entries = [];
    const fileList = ['platform.db'];
    entries.push({ name: 'platform.db', data: dbBuf, compress: true });

    const assetsDir = path.join(dataDir, 'assets');
    for (const f of listFilesRec(assetsDir)) {
      const name = `assets/${f.rel}`;
      entries.push({
        name,
        data: fs.readFileSync(f.full),
        compress: !ALREADY_COMPRESSED.test(f.rel),
      });
      fileList.push(name);
    }

    if (includeSecrets) {
      for (const fname of ['settings.json', 'platform-auth.json']) {
        const p = path.join(dataDir, fname);
        if (fs.existsSync(p)) {
          entries.push({ name: fname, data: fs.readFileSync(p), compress: true });
          fileList.push(fname);
        }
      }
    }

    const counts = {
      characters: db.prepare('SELECT COUNT(*) AS n FROM character').get().n,
      chats: db.prepare('SELECT COUNT(*) AS n FROM chat').get().n,
      messages: db.prepare('SELECT COUNT(*) AS n FROM message').get().n,
      worlds: db.prepare('SELECT COUNT(*) AS n FROM world').get().n,
    };

    const manifest = {
      _type: BACKUP_TYPE,
      version: 1,
      exportedAt: new Date().toISOString(),
      includeSecrets: !!includeSecrets,
      counts,
      files: fileList,
    };
    entries.unshift({
      name: 'manifest.json',
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
      compress: true,
    });

    return { buffer: makeZip(entries), manifest };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 从 zip Buffer 恢复数据库、资源和（若有）设置文件。 */
export function restoreBackupZip({ buf, library, dataDir } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw Object.assign(new Error('备份文件不能为空'), { status: 400 });
  if (!library?.store?.db) throw new Error('restoreBackupZip 需要 library');
  const db = library.store.db;
  const targetDir = dataDir || library.dataDir;

  let entries;
  try {
    entries = readZipEntries(buf);
  } catch (err) {
    throw Object.assign(new Error(`不是合法备份包：${err.message}`), { status: 400 });
  }

  const byName = new Map(entries.filter((e) => !e.name.endsWith('/')).map((e) => [e.name, e.data]));
  const manifestRaw = byName.get('manifest.json');
  const dbBuf = byName.get('platform.db');
  if (!manifestRaw || !dbBuf) {
    throw Object.assign(new Error('备份包缺少 manifest.json 或 platform.db'), { status: 400 });
  }
  let manifest;
  try { manifest = JSON.parse(manifestRaw.toString('utf8')); } catch { manifest = null; }
  if (!manifest || manifest._type !== BACKUP_TYPE) {
    throw Object.assign(new Error('备份包标识不匹配（非 caveduck-backup）'), { status: 400 });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-restore-'));
  const tmpDbFile = path.join(tmpDir, 'restore.db');
  try {
    fs.writeFileSync(tmpDbFile, dbBuf);
    // 先用 openDb 打开一次，确保是合法 SQLite 并迁移到当前 schema 版本
    const checkDb = openDb({ file: tmpDbFile });
    let hasCore = null;
    try {
      hasCore = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='character'").get();
    } finally {
      checkDb.close();
    }
    if (!hasCore) throw Object.assign(new Error('备份数据库缺少核心表'), { status: 400 });

    const escaped = tmpDbFile.replace(/'/g, "''");
    db.exec(`ATTACH DATABASE '${escaped}' AS bak`);
    try {
      withTx(db, () => {
        // 先关闭外键检查避免插入顺序或历史孤儿行卡死，提交前校验一致
        db.exec(`
          DELETE FROM embedding;
          DELETE FROM memory;
          DELETE FROM message_fts;
          DELETE FROM message;
          DELETE FROM chat_member;
          DELETE FROM chat;
          DELETE FROM character;
          DELETE FROM personal;
          DELETE FROM world;
          DELETE FROM prompt_preset;
          DELETE FROM quick_reply;
          DELETE FROM variable;
          DELETE FROM mcp_server;
          DELETE FROM plugin;
        `);
        db.exec(`
          INSERT INTO world (id, name, description, lorebook_json, created_at, updated_at)
            SELECT id, name, description, lorebook_json, created_at, updated_at FROM bak.world;
          INSERT INTO personal (id, name, persona_json, is_default, created_at, updated_at)
            SELECT id, name, persona_json, is_default, created_at, updated_at FROM bak.personal;
          INSERT INTO character (id, world_id, name, nickname, card_json, avatar_path, tags_json, created_at, updated_at)
            SELECT id, world_id, name, nickname, card_json, avatar_path, tags_json, created_at, updated_at FROM bak.character;
          INSERT INTO chat (id, character_id, personal_id, title, state_json, summary, settings_json, pinned, created_at, updated_at, compacted_through_id, compacted_at, is_group, group_mode)
            SELECT id, character_id, personal_id, title, state_json, summary, settings_json, pinned, created_at, updated_at, compacted_through_id, compacted_at, is_group, group_mode FROM bak.chat;
          INSERT INTO chat_member (chat_id, character_id, sort_order, muted, talkativeness, role_note, created_at)
            SELECT chat_id, character_id, sort_order, muted, talkativeness, role_note, created_at FROM bak.chat_member;
          INSERT INTO message (id, chat_id, role, body, raw, state_patch_json, meta_json, character_id, speaker_name, created_at)
            SELECT id, chat_id, role, body, raw, state_patch_json, meta_json, character_id, speaker_name, created_at FROM bak.message;
          INSERT INTO memory (id, chat_id, kind, content, pinned, meta_json, created_at)
            SELECT id, chat_id, kind, content, pinned, meta_json, created_at FROM bak.memory;
          INSERT INTO embedding (owner_kind, owner_id, chat_id, model, dim, vec, text_hash, created_at)
            SELECT owner_kind, owner_id, chat_id, model, dim, vec, text_hash, created_at FROM bak.embedding;
          INSERT INTO prompt_preset (id, name, description, preset_json, is_default, created_at, updated_at)
            SELECT id, name, description, preset_json, is_default, created_at, updated_at FROM bak.prompt_preset;
          INSERT INTO quick_reply (id, label, command, content, scope, sort_order, auto_send, created_at, updated_at)
            SELECT id, label, command, content, scope, sort_order, auto_send, created_at, updated_at FROM bak.quick_reply;
          INSERT INTO variable (scope, key, value_json, updated_at)
            SELECT scope, key, value_json, updated_at FROM bak.variable;
          INSERT INTO mcp_server (id, name, transport, command, args_json, env_json, url, headers_json, enabled, created_at, updated_at)
            SELECT id, name, transport, command, args_json, env_json, url, headers_json, enabled, created_at, updated_at FROM bak.mcp_server;
          INSERT INTO plugin (id, name, version, description, code, permissions_json, enabled, config_json, created_at, updated_at)
            SELECT id, name, version, description, code, permissions_json, enabled, config_json, created_at, updated_at FROM bak.plugin;
        `);
        // 同步 AUTOINCREMENT 序列
        const maxMsg = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM message').get().m;
        const maxMem = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM memory').get().m;
        db.exec('DELETE FROM sqlite_sequence WHERE name IN (\'message\', \'memory\')');
        if (maxMsg > 0) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('message', maxMsg);
        if (maxMem > 0) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('memory', maxMem);
        reindexAll(db);
      });
    } finally {
      try { db.exec('DETACH DATABASE bak'); } catch { /* ignore */ }
    }

    // 恢复资产文件与（可选）设置
    const assetsRoot = path.join(targetDir, 'assets');
    fs.mkdirSync(assetsRoot, { recursive: true });
    let restoredAssets = 0;
    for (const [name, data] of byName) {
      if (!name.startsWith('assets/')) continue;
      const dest = safeSubpath(assetsRoot, name.slice('assets/'.length));
      if (!dest) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      restoredAssets++;
    }

    let restoredSettings = false;
    for (const fname of ['settings.json', 'platform-auth.json']) {
      const data = byName.get(fname);
      if (!data) continue;
      try {
        JSON.parse(data.toString('utf8'));
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(path.join(targetDir, fname), data);
        if (fname === 'settings.json') restoredSettings = true;
      } catch { /* 损坏 JSON 忽略，不盖坏本地设置 */ }
    }

    return {
      ok: true,
      restored: {
        characters: db.prepare('SELECT COUNT(*) AS n FROM character').get().n,
        chats: db.prepare('SELECT COUNT(*) AS n FROM chat').get().n,
        messages: db.prepare('SELECT COUNT(*) AS n FROM message').get().n,
        assets: restoredAssets,
        settings: restoredSettings,
      },
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
