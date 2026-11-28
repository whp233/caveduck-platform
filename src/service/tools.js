// 工具调用服务：内置安全只读工具 + TRPG 骰子 + 持久化变量 + 记忆/世界书查询 + 可选网页抓取/搜索 + MCP + 插件工具。
import * as extras from '../store/extras.js';
import * as search from '../store/search.js';
import * as memories from '../store/memories.js';
import * as chars from '../store/characters.js';
import { htmlToText } from '../core/derive.js';
import { matchLorebook } from '../core/lorebook.js';

function isPrivateOrLoopbackHost(hostname = '') {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function rollDiceExpr(expr = '1d20') {
  const m = /^\s*(\d{0,2})d(\d{1,5})([+-]\d{1,5})?\s*$/i.exec(String(expr));
  if (!m) throw new Error('骰子格式不对，需要例如 1d20 / 2d6+3');
  const count = Math.min(20, Math.max(1, Number(m[1] || 1)));
  const sides = Math.min(10000, Math.max(2, Number(m[2])));
  const mod = Number(m[3] || 0);
  const rolls = Array.from({ length: count }, () => Math.floor(Math.random() * sides) + 1);
  const total = rolls.reduce((a, b) => a + b, 0) + mod;
  return { expr: `${count}d${sides}${mod ? (mod > 0 ? `+${mod}` : mod) : ''}`, rolls, mod, total };
}

export class ToolService {
  constructor({ db, mcp = null, plugins = null, fetchImpl = globalThis.fetch } = {}) {
    if (!db) throw new Error('ToolService 需要 db');
    this.db = db;
    this.mcp = mcp;
    this.plugins = plugins;
    this.fetch = fetchImpl;
  }

  /** 返回当前会话可用的全部工具声明（内置 + 插件 + MCP）。 */
  listTools({ chatId = null, characterId = null, settings = {}, chatState = {} } = {}) {
    const tools = [
      {
        name: 'roll_dice',
        description: '掷 TRPG 多面骰（支持如 1d20、2d6+3）',
        parameters: {
          type: 'object',
          required: ['expr'],
          properties: { expr: { type: 'string', description: '骰子表达式，如 1d20 或 2d6+3' } },
        },
        source: 'builtin',
        execute: async ({ expr = '1d20' }) => rollDiceExpr(expr),
      },
      {
        name: 'get_current_time',
        description: '获取本地当前日期时间与星期',
        parameters: { type: 'object', properties: {} },
        source: 'builtin',
        execute: async () => {
          const d = new Date();
          return { iso: d.toISOString(), local: d.toLocaleString('zh-CN'), weekday: d.getDay() };
        },
      },
      {
        name: 'memory_search',
        description: '检索当前会话的早期对话记录与锁定笔记/事实记忆',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: { query: { type: 'string' }, limit: { type: 'number' } },
        },
        source: 'builtin',
        execute: async ({ query = '', limit = 5 }) => {
          if (!chatId) return { hits: [], facts: {} };
          const hits = search.searchMessages(this.db, String(query), { chatId, limit: Math.min(10, Number(limit) || 5) });
          const bundle = memories.memoryBundle(this.db, chatId);
          return {
            hits: hits.map((h) => ({ id: h.id, role: h.role, body: h.body })),
            lockedNotes: bundle.lockedNotes,
            facts: bundle.facts,
          };
        },
      },
      {
        name: 'lorebook_lookup',
        description: '按关键词检索当前角色与关联世界的世界书条目',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: { query: { type: 'string' } },
        },
        source: 'builtin',
        execute: async ({ query = '' }) => {
          const c = characterId ? chars.getCharacter(this.db, characterId) : null;
          if (!c) return { hits: [] };
          const w = c.world_id ? chars.getWorld(this.db, c.world_id) : null;
          const res = matchLorebook({ card: c.card, world: w, input: String(query) });
          return { hits: res.hits };
        },
      },
      {
        name: 'state_read',
        description: '读取当前角色状态栏变量的最新数值',
        parameters: { type: 'object', properties: {} },
        source: 'builtin',
        execute: async () => ({ state: chatState ?? {} }),
      },
      {
        name: 'variable_get',
        description: '读取持久化剧情变量（scope 可为 chat 或 global）',
        parameters: {
          type: 'object',
          required: ['key'],
          properties: { key: { type: 'string' }, scope: { type: 'string' } },
        },
        source: 'builtin',
        execute: async ({ key, scope = 'chat' }) => {
          const s = scope === 'global' || !chatId ? 'global' : `chat:${chatId}`;
          return { key, scope: s, value: extras.getVariable(this.db, { scope: s, key }) ?? null };
        },
      },
      {
        name: 'variable_set',
        description: '写入持久化剧情变量（可在后续宏与插件间共享）',
        parameters: {
          type: 'object',
          required: ['key', 'value'],
          properties: { key: { type: 'string' }, value: {}, scope: { type: 'string' } },
        },
        source: 'builtin',
        execute: async ({ key, value, scope = 'chat' }) => {
          const s = scope === 'global' || !chatId ? 'global' : `chat:${chatId}`;
          const saved = extras.setVariable(this.db, { scope: s, key, value });
          return { key, scope: s, value: saved };
        },
      },
      {
        name: 'tavo_ask_user',
        description: '当缺乏关键设定或需要玩家明确决定分支走向时，暂停并向用户发问',
        parameters: {
          type: 'object',
          required: ['question'],
          properties: { question: { type: 'string' } },
        },
        source: 'builtin',
        execute: async ({ question = '' }) => ({ waitingForUser: true, question: String(question) }),
      },
    ];

    if (settings.toolsAllowWeb) {
      tools.push({
        name: 'web_fetch',
        description: '抓取公开网页的正文文本（只读 HTTP GET）',
        parameters: {
          type: 'object',
          required: ['url'],
          properties: { url: { type: 'string' } },
        },
        source: 'builtin-web',
        execute: async ({ url = '' }) => {
          const u = new URL(String(url));
          if (!['http:', 'https:'].includes(u.protocol) || isPrivateOrLoopbackHost(u.hostname)) {
            throw new Error('仅允许访问公网 HTTP(S) 地址');
          }
          const res = await this.fetch(u.toString(), { signal: AbortSignal.timeout(10_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const raw = await res.text();
          return { url: u.toString(), text: htmlToText(raw).slice(0, 4000) };
        },
      });
      if (settings.tavilyApiKey) {
        tools.push({
          name: 'web_search',
          description: '使用 Tavily 搜索公开网页资料',
          parameters: {
            type: 'object',
            required: ['query'],
            properties: { query: { type: 'string' } },
          },
          source: 'builtin-web',
          execute: async ({ query = '' }) => {
            const res = await this.fetch('https://api.tavily.com/search', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ api_key: settings.tavilyApiKey, query: String(query), max_results: 5 }),
              signal: AbortSignal.timeout(12_000),
            });
            if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
            const json = await res.json();
            return { results: (json.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content?.slice(0, 300) })) };
          },
        });
      }
    }

    if (this.plugins) {
      tools.push(...this.plugins.collectTools({ chatId, characterId }));
    }
    if (this.mcp) {
      tools.push(...this.mcp.cachedTools());
    }
    return tools;
  }

  async execute(call, context = {}) {
    const name = call?.function?.name ?? call?.name ?? '';
    let args = {};
    if (typeof call?.function?.arguments === 'string') {
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
    } else if (call?.arguments && typeof call.arguments === 'object') {
      args = call.arguments;
    }
    const tools = this.listTools(context);
    const tool = tools.find((t) => t.name === name);
    if (!tool) return { error: `未知工具：${name}` };
    try {
      return await tool.execute(args);
    } catch (err) {
      return { error: err?.message ?? String(err) };
    }
  }
}
