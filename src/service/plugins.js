// TavoJS 兼容 JS 插件沙箱 + `.tpg` 压缩包导入器。
//
// 安全模型：
//   - 用 Node 原生 `node:vm` 在独立隔离上下文跑插件脚本（无 require / process / fs / 网络直接权）；
//   - 每次执行受严格超时保护（500ms），异步钩子各自捕获异常，单一插件崩溃不影响主对话；
//   - 对齐 `tavo-choice-plugin` 实测到的真实 TavoJS API：
//       tavo.plugin.config.get(key) / tavo.plugin.i18n.t(key, params) / tavo.plugin.on(event, fn)
//       tavo.variable.get(key) / tavo.variable.set(key, val) (+ 兼容别名 tavo.variables)
//       tavo.message.count() / tavo.message.find(idx, filter) / tavo.message.list()
//       tavo.character.get() / tavo.regex.apply(text, rules) / tavo.tools.register(...) / tavo.input.set/send
import vm from 'node:vm';
import * as extras from '../store/extras.js';
import * as messages from '../store/messages.js';
import * as chars from '../store/characters.js';
import { readZipEntries } from '../core/charx.js';
import { applyRegexRules } from '../core/regex.js';

function pickLocalizedField(val, locales = {}) {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object' && typeof val.$t === 'string') {
    const key = val.$t;
    return locales['zh-CN']?.[key] ?? locales.en?.[key] ?? key;
  }
  return '';
}

/** 解压 .tpg 插件压缩包（zip：manifest.json + entry.js + locales/*）。 */
export function parseTpgPackage(buf) {
  const entries = readZipEntries(buf);
  const byName = new Map(entries.filter((e) => !e.name.endsWith('/')).map((e) => [e.name.replace(/^\/+/, ''), e.data]));
  const manifestBuf = byName.get('manifest.json');
  if (!manifestBuf) throw Object.assign(new Error('.tpg 插件包缺少 manifest.json'), { status: 400 });
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const entryName = String(manifest.entry || 'entry.js').replace(/^\/+/, '');
  const codeBuf = byName.get(entryName);
  if (!codeBuf) throw Object.assign(new Error(`.tpg 插件包缺少入口文件 ${entryName}`), { status: 400 });

  const locales = {};
  for (const [k, v] of Object.entries(manifest.localization?.resources ?? {})) {
    const fileBuf = byName.get(String(v).replace(/^\/+/, ''));
    if (!fileBuf) continue;
    try { locales[k] = JSON.parse(fileBuf.toString('utf8')); } catch { /* ignore bad locale */ }
  }

  const defaults = {};
  for (const field of manifest.contributes?.settings?.schema ?? []) {
    if (field?.key && field.default !== undefined) {
      defaults[field.key] = pickLocalizedField(field.default, locales) || field.default;
    }
  }

  return {
    id: String(manifest.id || '').trim() || undefined,
    name: pickLocalizedField(manifest.name, locales) || manifest.id || 'Tavo 插件',
    version: String(manifest.version || '1.0.0'),
    description: pickLocalizedField(manifest.description, locales) || '',
    code: codeBuf.toString('utf8'),
    permissions: Array.isArray(manifest.permissions) ? manifest.permissions.map(String) : [],
    config: { settings: defaults, locales, manifest },
  };
}

export class PluginService {
  constructor({ db } = {}) {
    if (!db) throw new Error('PluginService 需要 db');
    this.db = db;
    this._logs = new Map();
    this._lastCompile = null;
  }

  _pushLog(pluginId, level, args) {
    const list = this._logs.get(pluginId) ?? [];
    list.push({
      ts: Date.now(),
      level,
      text: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '),
    });
    if (list.length > 50) list.splice(0, list.length - 50);
    this._logs.set(pluginId, list);
  }

  getLogs(pluginId) {
    return this._logs.get(pluginId) ?? [];
  }

  list() {
    return extras.listPlugins(this.db).map((p) => ({
      ...p,
      logs: this.getLogs(p.id),
    }));
  }

  install({ name, version, description, code, permissions, enabled = true, config = {} } = {}) {
    if (!String(code ?? '').trim()) throw Object.assign(new Error('插件代码不能为空'), { status: 400 });
    return extras.createPlugin(this.db, { name, version, description, code, permissions, enabled, config });
  }

  importTpg(buf) {
    const parsed = parseTpgPackage(buf);
    const existing = parsed.id ? extras.getPlugin(this.db, parsed.id) : null;
    if (existing) return extras.updatePlugin(this.db, parsed.id, parsed);
    return extras.createPlugin(this.db, parsed);
  }

  update(id, patch) {
    return extras.updatePlugin(this.db, id, patch);
  }

  remove(id) {
    return extras.deletePlugin(this.db, id);
  }

  /** 在独立 VM 沙箱内实例化指定插件（返回注册好的钩子、工具和虚拟 window 对象）。 */
  instantiate(plugin, ctx = {}) {
    const chatId = ctx.chatId || null;
    const scope = chatId ? `chat:${chatId}` : 'global';
    const hooks = new Map();
    const tools = [];
    const queuedInputs = [];
    const cfgMap = plugin.config?.settings ?? plugin.config ?? {};
    const locales = plugin.config?.locales ?? {};
    const zh = locales['zh-CN'] ?? locales.en ?? {};

    const perms = Array.isArray(plugin.permissions) ? plugin.permissions.map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean) : [];
    const hasPerm = (req) => {
      if (!perms.length) return true; // 未声明 permissions 的旧清单按兼容放行；显式声明则按最小权限校验
      if (perms.includes('*') || perms.includes('all')) return true;
      const r = String(req).toLowerCase();
      const [ns] = r.split(':');
      const aliases = {
        variables: ['variables', 'variable'],
        messages: ['messages', 'message'],
        character: ['character', 'characters'],
        tools: ['tools', 'tool'],
      }[ns] ?? [ns];
      if (perms.includes(r)) return true;
      for (const a of aliases) {
        if (perms.includes(a) || perms.includes(`${a}:*`) || (r.includes(':') && perms.includes(`${a}:${r.split(':')[1]}`))) return true;
      }
      return false;
    };
    const requirePerm = (req) => {
      if (!hasPerm(req)) throw new Error(`插件「${plugin.name}」缺少权限：${req}`);
    };

    const addHook = (event, fn) => {
      if (typeof fn !== 'function') return;
      const ev = String(event);
      if (!hooks.has(ev)) hooks.set(ev, []);
      hooks.get(ev).push(fn);
    };

    const varApi = {
      get: (key, s = scope) => { requirePerm('variables:read'); return extras.getVariable(this.db, { scope: s || scope, key }); },
      set: (key, value, s = scope) => { requirePerm('variables:write'); return extras.setVariable(this.db, { scope: s || scope, key, value }); },
      delete: (key, s = scope) => { requirePerm('variables:write'); return extras.deleteVariable(this.db, { scope: s || scope, key }); },
      list: (s = scope) => { requirePerm('variables:read'); return extras.listVariables(this.db, { scope: s || scope }); },
    };

    const msgApi = {
      count: () => { requirePerm('messages:read'); return chatId ? messages.countMessages(this.db, chatId) : 0; },
      list: (limit = 50) => {
        requirePerm('messages:read');
        return chatId
          ? messages.listMessages(this.db, chatId, { limit }).map((m) => ({
            id: m.id, role: m.role, content: m.body, body: m.body, speakerName: m.speaker_name || '',
          }))
          : [];
      },
      find: (idx = 0, filter = {}) => {
        requirePerm('messages:read');
        if (!chatId) return [];
        let rows = messages.listMessages(this.db, chatId, { limit: 5000 });
        if (filter?.role) rows = rows.filter((r) => r.role === filter.role);
        const mapped = rows.map((m) => ({
          id: m.id, role: m.role, content: m.body, body: m.body, speakerName: m.speaker_name || '',
        }));
        if (typeof idx === 'number') {
          const item = mapped[idx] ?? mapped.at(-1);
          return item ? [item] : [];
        }
        return mapped;
      },
    };

    const fakeWindow = {
      dispatchEvent: (ev) => { this._pushLog(plugin.id, 'event', [ev?.type || 'event', ev?.detail ?? null]); },
    };

    const tavo = {
      version: '1.0.0-caveduck',
      plugin: {
        id: plugin.id,
        name: plugin.name,
        config: {
          get: (k) => (k in cfgMap ? cfgMap[k] : undefined),
        },
        i18n: {
          t: (k, params = {}) => {
            let txt = String(zh[k] ?? k);
            for (const [pk, pv] of Object.entries(params ?? {})) txt = txt.replaceAll(`{{${pk}}}`, String(pv));
            return txt;
          },
        },
        on: addHook,
      },
      hooks: { on: addHook },
      variable: varApi,
      variables: varApi,
      message: msgApi,
      messages: msgApi,
      character: {
        get: () => { requirePerm('character:read'); return ctx.characterId ? chars.getCharacter(this.db, ctx.characterId) : null; },
      },
      regex: {
        apply: (text, rules = []) => { requirePerm('regex:apply'); return applyRegexRules(text, rules, 'prompt', 'all'); },
      },
      input: {
        set: (text) => { requirePerm('input:write'); queuedInputs.push({ action: 'set', text: String(text ?? '') }); return true; },
        send: () => { requirePerm('input:send'); queuedInputs.push({ action: 'send' }); return true; },
      },
      tools: {
        register: (spec = {}) => {
          requirePerm('tools:register');
          if (!spec.name || typeof spec.handler !== 'function') return;
          tools.push({
            name: String(spec.name),
            description: String(spec.description || spec.name),
            parameters: spec.parameters && typeof spec.parameters === 'object'
              ? spec.parameters
              : { type: 'object', properties: {} },
            execute: async (args) => spec.handler(args, ctx),
          });
        },
      },
      log: (...args) => this._pushLog(plugin.id, 'log', args),
    };

    const sandboxConsole = {
      log: (...a) => this._pushLog(plugin.id, 'log', a),
      warn: (...a) => this._pushLog(plugin.id, 'warn', a),
      error: (...a) => this._pushLog(plugin.id, 'error', a),
    };

    const CustomEventPolyfill = class CustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
    };

    const vmCtx = vm.createContext({
      tavo,
      window: fakeWindow,
      CustomEvent: CustomEventPolyfill,
      console: sandboxConsole,
      JSON,
      Math,
      Date,
      RegExp,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Map,
      Set,
      Promise,
    }, {
      codeGeneration: { strings: false, wasm: false },
    });

    vm.runInContext(String(plugin.code || ''), vmCtx, {
      timeout: 500,
      filename: `plugin-${plugin.id}.js`,
    });

    return { plugin, hooks, tools, queuedInputs, logs: this.getLogs(plugin.id) };
  }

  /** 触发某类钩子并返回汇总变更与错误记录。 */
  async runHook(eventName, payload = {}, ctx = {}) {
    const active = extras.listPlugins(this.db).filter((p) => p.enabled);
    const errors = [];
    let current = { ...payload };
    for (const p of active) {
      try {
        const inst = this.instantiate(p, ctx);
        const fns = inst.hooks.get(eventName) ?? [];
        for (const fn of fns) {
          const out = await Promise.race([
            Promise.resolve(fn(current)),
            new Promise((_, rej) => setTimeout(() => rej(new Error('插件钩子超时（500ms）')), 500)),
          ]);
          if (out && typeof out === 'object' && !Array.isArray(out)) {
            current = { ...current, ...out };
          }
        }
      } catch (err) {
        this._pushLog(p.id, 'error', [err?.message ?? String(err)]);
        errors.push({ pluginId: p.id, name: p.name, error: err?.message ?? String(err) });
      }
    }
    return { payload: current, errors };
  }

  /** 汇总所有已启用插件注册的 AI Tool。 */
  collectTools(ctx = {}) {
    const active = extras.listPlugins(this.db).filter((p) => p.enabled);
    const all = [];
    for (const p of active) {
      try {
        const inst = this.instantiate(p, ctx);
        for (const t of inst.tools) {
          all.push({ ...t, source: `plugin:${p.name}`, pluginId: p.id });
        }
      } catch (err) {
        this._pushLog(p.id, 'error', [err?.message ?? String(err)]);
      }
    }
    return all;
  }

  /** 试运行单个插件（设置页点「测试运行」时使用）。 */
  async testPlugin(id, ctx = {}) {
    const p = extras.getPlugin(this.db, id);
    if (!p) throw Object.assign(new Error('插件不存在'), { status: 404 });
    const inst = this.instantiate(p, ctx);
    if (inst.hooks.has('chat:opened')) {
      for (const fn of inst.hooks.get('chat:opened')) await fn({ chatId: ctx.chatId ?? null });
    }
    return {
      ok: true,
      id: p.id,
      name: p.name,
      hooks: [...inst.hooks.keys()],
      tools: inst.tools.map((t) => ({ name: t.name, description: t.description })),
      logs: this.getLogs(p.id),
    };
  }
}
