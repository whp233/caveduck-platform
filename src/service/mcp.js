// MCP 客户端（stdio + HTTP JSON-RPC 2.0）与本地 MCP 服务端（Streamable HTTP POST /mcp）。
import { spawn } from 'node:child_process';
import * as extras from '../store/extras.js';
import * as chars from '../store/characters.js';
import * as chatsStore from '../store/chats.js';
import * as messages from '../store/messages.js';
import * as memories from '../store/memories.js';
import { buildHeaders } from '../providers/auth.js';

const PROTOCOL_VERSION = '2024-11-05';

async function callHttpRpc(server, method, params = {}, fetchImpl = globalThis.fetch) {
  const url = String(server.url || '').trim();
  if (!url) throw Object.assign(new Error('HTTP MCP 服务缺少 URL'), { status: 400 });
  const headers = buildHeaders({
    provider: 'openai',
    custom: server.headers ?? {},
    base: { 'content-type': 'application/json', accept: 'application/json' },
  });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw Object.assign(new Error(`MCP HTTP ${res.status}：${txt.slice(0, 200)}`), { status: 502 });
  }
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
  return json.result;
}

/** 启动一次短连接 Stdio MCP 会话并执行请求序列（零常驻僵尸进程风险）。 */
async function callStdioRpc(server, requests = []) {
  const cmd = String(server.command || '').trim();
  if (!cmd) throw Object.assign(new Error('Stdio MCP 服务缺少 command'), { status: 400 });
  const args = Array.isArray(server.args) ? server.args.map(String) : [];
  const env = { ...process.env, ...(server.env && typeof server.env === 'object' ? server.env : {}) };

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map();
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('Stdio MCP 请求超时（15s）'));
    }, 15_000);

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      fn(val);
    };

    child.on('error', (err) => finish(reject, err));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id != null && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } catch { /* 忽略非 JSON 日志行 */ }
      }
    });

    (async () => {
      try {
        const sendReq = (id, method, params) => new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
        await sendReq(1, 'initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'caveduck-platform', version: '0.15.0' },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
        const results = [];
        let nextId = 2;
        for (const r of requests) {
          results.push(await sendReq(nextId++, r.method, r.params ?? {}));
        }
        finish(resolve, results);
      } catch (err) {
        finish(reject, err);
      }
    })();
  });
}

export class McpClientService {
  constructor({ db, fetchImpl = globalThis.fetch } = {}) {
    if (!db) throw new Error('McpClientService 需要 db');
    this.db = db;
    this.fetch = fetchImpl;
    this._toolCache = new Map();
  }

  listServers() {
    return extras.listMcpServers(this.db).map((s) => ({
      ...s,
      tools: this._toolCache.get(s.id) ?? [],
    }));
  }

  async syncServer(id) {
    const server = extras.getMcpServer(this.db, id);
    if (!server) throw Object.assign(new Error('MCP 服务不存在'), { status: 404 });
    let result;
    if (server.transport === 'http') {
      try {
        await callHttpRpc(server, 'initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'caveduck-platform', version: '0.15.0' },
        }, this.fetch);
      } catch { /* 部分简易 HTTP MCP 仅实现 tools/list */ }
      result = await callHttpRpc(server, 'tools/list', {}, this.fetch);
    } else {
      const [listed] = await callStdioRpc(server, [{ method: 'tools/list', params: {} }]);
      result = listed;
    }
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    this._toolCache.set(server.id, tools);
    return { serverId: server.id, name: server.name, tools };
  }

  async callTool(serverId, toolName, args = {}) {
    const server = extras.getMcpServer(this.db, serverId);
    if (!server || !server.enabled) throw Object.assign(new Error('MCP 服务不存在或未启用'), { status: 404 });
    if (server.transport === 'http') {
      return callHttpRpc(server, 'tools/call', { name: toolName, arguments: args }, this.fetch);
    }
    const [out] = await callStdioRpc(server, [{ method: 'tools/call', params: { name: toolName, arguments: args } }]);
    return out;
  }

  cachedTools() {
    const out = [];
    for (const s of extras.listMcpServers(this.db)) {
      if (!s.enabled) continue;
      for (const t of this._toolCache.get(s.id) ?? []) {
        out.push({
          name: `mcp_${s.name.replace(/[^a-zA-Z0-9_]/g, '_')}_${t.name}`.slice(0, 64),
          mcpServerId: s.id,
          mcpToolName: t.name,
          description: `[MCP:${s.name}] ${t.description ?? t.name}`,
          parameters: t.inputSchema ?? { type: 'object', properties: {} },
          source: `mcp:${s.name}`,
          execute: async (args) => this.callTool(s.id, t.name, args),
        });
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// 本地 MCP 被控端（POST /mcp —— 对齐 tavern-home/docs/mcp-server.md）
// ---------------------------------------------------------------------------
export const LOCAL_MCP_TOOLS = [
  { name: 'list_characters', description: '列出本地角色卡', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  { name: 'list_chats', description: '列出会话', inputSchema: { type: 'object', properties: { characterId: { type: 'string' }, q: { type: 'string' } } } },
  { name: 'list_messages', description: '读取会话历史消息', inputSchema: { type: 'object', required: ['chatId'], properties: { chatId: { type: 'string' }, limit: { type: 'number' } } } },
  { name: 'list_memories', description: '读取会话长期记忆', inputSchema: { type: 'object', required: ['chatId'], properties: { chatId: { type: 'string' } } } },
  { name: 'create_memory', description: '新增锁定笔记或事实记忆', inputSchema: { type: 'object', required: ['chatId', 'content'], properties: { chatId: { type: 'string' }, kind: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'list_prompt_presets', description: '列出所有对话预设包', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_variables', description: '读取变量表', inputSchema: { type: 'object', properties: { scope: { type: 'string' } } } },
  { name: 'set_variable', description: '写入变量', inputSchema: { type: 'object', required: ['key', 'value'], properties: { scope: { type: 'string' }, key: { type: 'string' }, value: {} } } },
];

export function handleLocalMcpRpc(rpc, { library, chatService } = {}) {
  if (!rpc || typeof rpc !== 'object') {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } };
  }
  const { id, method, params = {} } = rpc;
  if (id === undefined || method?.startsWith('notifications/')) {
    return { status: 202, body: null };
  }
  const db = library.store.db;
  const ok = (result) => ({ status: 200, body: { jsonrpc: '2.0', id, result } });

  if (method === 'initialize') {
    return ok({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'caveduck-platform', version: '0.15.0' },
    });
  }
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: LOCAL_MCP_TOOLS });
  if (method === 'tools/call') {
    const name = String(params?.name ?? '');
    const args = params?.arguments ?? {};
    let data;
    try {
      switch (name) {
        case 'list_characters': data = library.list({ q: args.q }); break;
        case 'list_chats': data = chatService.listChats({ characterId: args.characterId, q: args.q }); break;
        case 'list_messages': data = messages.listMessages(db, String(args.chatId), { limit: Number(args.limit) || 50 }); break;
        case 'list_memories': data = memories.memoryBundle(db, String(args.chatId)); break;
        case 'create_memory': data = chatService.memory.add(String(args.chatId), { kind: args.kind || 'locked_note', content: args.content }); break;
        case 'list_prompt_presets': data = extras.listPromptPresets(db); break;
        case 'list_variables': data = extras.listVariables(db, { scope: args.scope || 'global' }); break;
        case 'set_variable': data = { key: args.key, value: extras.setVariable(db, { scope: args.scope || 'global', key: args.key, value: args.value }) }; break;
        default:
          return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `未知工具：${name}` } } };
      }
      return ok({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    } catch (err) {
      return ok({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: err?.message ?? String(err) }) }] });
    }
  }
  return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } };
}
