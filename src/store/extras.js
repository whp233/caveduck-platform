// M15 扩展表仓储：对话预设包、快捷回复、持久化变量、MCP 服务与 JS 插件。
import {
  now, newId, toJson, hydrate, parseJson, withTx, sqlBool,
} from './db.js';

// ---------------------------------------------------------------------------
// 对话预设包 (prompt_preset)
// ---------------------------------------------------------------------------
const PRESET_HYDRATE = { json: { preset_json: {} }, bool: ['is_default'] };

export function listPromptPresets(db) {
  return db.prepare('SELECT * FROM prompt_preset ORDER BY is_default DESC, updated_at DESC').all()
    .map((r) => hydrate(r, PRESET_HYDRATE));
}

export function getPromptPreset(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM prompt_preset WHERE id = ?').get(id), PRESET_HYDRATE);
}

export function getDefaultPromptPreset(db) {
  const row = db.prepare('SELECT id FROM prompt_preset WHERE is_default = 1 LIMIT 1').get();
  return row ? getPromptPreset(db, row.id) : null;
}

export function createPromptPreset(db, {
  id, name = '未命名预设', description = '', preset = {}, isDefault = false,
} = {}) {
  const pid = id || newId();
  const ts = now();
  return withTx(db, () => {
    if (isDefault) db.exec('UPDATE prompt_preset SET is_default = 0');
    db.prepare(`
      INSERT INTO prompt_preset (id, name, description, preset_json, is_default, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(pid, String(name || '未命名预设'), String(description || ''), toJson(preset, {}), sqlBool(isDefault), ts, ts);
    return getPromptPreset(db, pid);
  });
}

export function updatePromptPreset(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM prompt_preset WHERE id = ?').get(id);
  if (!cur) return null;
  return withTx(db, () => {
    if (patch.isDefault) db.exec('UPDATE prompt_preset SET is_default = 0');
    db.prepare(`
      UPDATE prompt_preset
         SET name = ?, description = ?, preset_json = ?, is_default = ?, updated_at = ?
       WHERE id = ?
    `).run(
      patch.name ?? cur.name,
      patch.description ?? cur.description,
      toJson(patch.preset ?? parseJson(cur.preset_json, {}), {}),
      patch.isDefault === undefined ? cur.is_default : sqlBool(patch.isDefault),
      now(),
      id,
    );
    return getPromptPreset(db, id);
  });
}

export function deletePromptPreset(db, id) {
  return db.prepare('DELETE FROM prompt_preset WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------------------
// 快捷回复 (quick_reply)
// ---------------------------------------------------------------------------
const QR_HYDRATE = { bool: ['auto_send'] };

export function listQuickReplies(db, { scope } = {}) {
  const sql = scope
    ? 'SELECT * FROM quick_reply WHERE scope = ? OR scope = \'global\' ORDER BY sort_order ASC, created_at ASC'
    : 'SELECT * FROM quick_reply ORDER BY sort_order ASC, created_at ASC';
  const rows = scope ? db.prepare(sql).all(scope) : db.prepare(sql).all();
  return rows.map((r) => hydrate(r, QR_HYDRATE));
}

export function getQuickReply(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM quick_reply WHERE id = ?').get(id), QR_HYDRATE);
}

export function createQuickReply(db, {
  id, label = '快捷', command = '', content = '', scope = 'global', sortOrder = 0, autoSend = false,
} = {}) {
  const qid = id || newId();
  const ts = now();
  const cleanCmd = String(command ?? '').trim().replace(/^\/+/, '');
  db.prepare(`
    INSERT INTO quick_reply (id, label, command, content, scope, sort_order, auto_send, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(qid, String(label || '快捷'), cleanCmd, String(content || ''), String(scope || 'global'), Number(sortOrder) || 0, sqlBool(autoSend), ts, ts);
  return getQuickReply(db, qid);
}

export function updateQuickReply(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM quick_reply WHERE id = ?').get(id);
  if (!cur) return null;
  const cleanCmd = patch.command !== undefined
    ? String(patch.command ?? '').trim().replace(/^\/+/, '')
    : cur.command;
  db.prepare(`
    UPDATE quick_reply
       SET label = ?, command = ?, content = ?, scope = ?, sort_order = ?, auto_send = ?, updated_at = ?
     WHERE id = ?
  `).run(
    patch.label ?? cur.label,
    cleanCmd,
    patch.content ?? cur.content,
    patch.scope ?? cur.scope,
    patch.sortOrder !== undefined ? (Number(patch.sortOrder) || 0) : cur.sort_order,
    patch.autoSend === undefined ? cur.auto_send : sqlBool(patch.autoSend),
    now(),
    id,
  );
  return getQuickReply(db, id);
}

export function deleteQuickReply(db, id) {
  return db.prepare('DELETE FROM quick_reply WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------------------
// 持久变量 (variable) —— 支持宏 getvar/getglobalvar 与 JS 插件
// ---------------------------------------------------------------------------
export function listVariables(db, { scope = 'global' } = {}) {
  const rows = db.prepare('SELECT key, value_json FROM variable WHERE scope = ? ORDER BY key').all(scope);
  const out = {};
  for (const r of rows) out[r.key] = parseJson(r.value_json, '');
  return out;
}

export function getVariable(db, { scope = 'global', key } = {}) {
  if (!key) return undefined;
  const row = db.prepare('SELECT value_json FROM variable WHERE scope = ? AND key = ?').get(scope, String(key));
  return row ? parseJson(row.value_json, '') : undefined;
}

export function setVariable(db, { scope = 'global', key, value = '' } = {}) {
  if (!key) throw new Error('variable key 不能为空');
  db.prepare(`
    INSERT INTO variable (scope, key, value_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(String(scope || 'global'), String(key), JSON.stringify(value ?? ''), now());
  return getVariable(db, { scope, key });
}

export function deleteVariable(db, { scope = 'global', key } = {}) {
  return db.prepare('DELETE FROM variable WHERE scope = ? AND key = ?').run(String(scope || 'global'), String(key)).changes > 0;
}

export function clearVariables(db, { scope = 'global' } = {}) {
  return db.prepare('DELETE FROM variable WHERE scope = ?').run(String(scope || 'global')).changes;
}

// ---------------------------------------------------------------------------
// MCP 服务器配置 (mcp_server)
// ---------------------------------------------------------------------------
const MCP_HYDRATE = { json: { args_json: [], env_json: {}, headers_json: {} }, bool: ['enabled'] };

export function listMcpServers(db) {
  return db.prepare('SELECT * FROM mcp_server ORDER BY updated_at DESC').all()
    .map((r) => hydrate(r, MCP_HYDRATE));
}

export function getMcpServer(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM mcp_server WHERE id = ?').get(id), MCP_HYDRATE);
}

export function createMcpServer(db, {
  id, name = '', transport = 'stdio', command = '', args = [], env = {}, url = '', headers = {}, enabled = true,
} = {}) {
  const mid = id || newId();
  const ts = now();
  const tr = transport === 'http' ? 'http' : 'stdio';
  db.prepare(`
    INSERT INTO mcp_server (id, name, transport, command, args_json, env_json, url, headers_json, enabled, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    mid, String(name || 'MCP 服务'), tr, String(command || ''),
    toJson(Array.isArray(args) ? args : [], []),
    toJson(env && typeof env === 'object' ? env : {}, {}),
    String(url || ''),
    toJson(headers && typeof headers === 'object' ? headers : {}, {}),
    sqlBool(enabled), ts, ts,
  );
  return getMcpServer(db, mid);
}

export function updateMcpServer(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM mcp_server WHERE id = ?').get(id);
  if (!cur) return null;
  const tr = patch.transport !== undefined ? (patch.transport === 'http' ? 'http' : 'stdio') : cur.transport;
  db.prepare(`
    UPDATE mcp_server
       SET name = ?, transport = ?, command = ?, args_json = ?, env_json = ?,
           url = ?, headers_json = ?, enabled = ?, updated_at = ?
     WHERE id = ?
  `).run(
    patch.name ?? cur.name,
    tr,
    patch.command ?? cur.command,
    toJson(patch.args ?? parseJson(cur.args_json, []), []),
    toJson(patch.env ?? parseJson(cur.env_json, {}), {}),
    patch.url ?? cur.url,
    toJson(patch.headers ?? parseJson(cur.headers_json, {}), {}),
    patch.enabled === undefined ? cur.enabled : sqlBool(patch.enabled),
    now(),
    id,
  );
  return getMcpServer(db, id);
}

export function deleteMcpServer(db, id) {
  return db.prepare('DELETE FROM mcp_server WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------------------
// JS 插件 (plugin)
// ---------------------------------------------------------------------------
const PLUGIN_HYDRATE = { json: { permissions_json: [], config_json: {} }, bool: ['enabled'] };

export function listPlugins(db) {
  return db.prepare('SELECT * FROM plugin ORDER BY updated_at DESC').all()
    .map((r) => hydrate(r, PLUGIN_HYDRATE));
}

export function getPlugin(db, id) {
  if (!id) return null;
  return hydrate(db.prepare('SELECT * FROM plugin WHERE id = ?').get(id), PLUGIN_HYDRATE);
}

export function createPlugin(db, {
  id, name = '未命名插件', version = '1.0.0', description = '', code = '', permissions = [], enabled = true, config = {},
} = {}) {
  const pid = id || newId();
  const ts = now();
  db.prepare(`
    INSERT INTO plugin (id, name, version, description, code, permissions_json, enabled, config_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(
    pid, String(name || '未命名插件'), String(version || '1.0.0'), String(description || ''),
    String(code || ''), toJson(Array.isArray(permissions) ? permissions : [], []),
    sqlBool(enabled), toJson(config && typeof config === 'object' ? config : {}, {}), ts, ts,
  );
  return getPlugin(db, pid);
}

export function updatePlugin(db, id, patch = {}) {
  const cur = db.prepare('SELECT * FROM plugin WHERE id = ?').get(id);
  if (!cur) return null;
  db.prepare(`
    UPDATE plugin
       SET name = ?, version = ?, description = ?, code = ?, permissions_json = ?,
           enabled = ?, config_json = ?, updated_at = ?
     WHERE id = ?
  `).run(
    patch.name ?? cur.name,
    patch.version ?? cur.version,
    patch.description ?? cur.description,
    patch.code ?? cur.code,
    toJson(patch.permissions ?? parseJson(cur.permissions_json, []), []),
    patch.enabled === undefined ? cur.enabled : sqlBool(patch.enabled),
    toJson(patch.config ?? parseJson(cur.config_json, {}), {}),
    now(),
    id,
  );
  return getPlugin(db, id);
}

export function deletePlugin(db, id) {
  return db.prepare('DELETE FROM plugin WHERE id = ?').run(id).changes > 0;
}
