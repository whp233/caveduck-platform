// 文本宏替换（SillyTavern / Tavo 那一套 `{{char}}` / `{{user}}` / `{{group}}` / 变量 / 条件）。
//
// 为什么不放在前端：提示词检查器、CLI 导入、测试都走 core，放这里一处生效。
// 认不出来的宏原样保留 —— 宁可让模型看到 `{{unknown}}`，也不要静默吞掉用户写的占位符。
import { evaluateCondition } from './conditionExpr.js';

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function pad(n) {
  return String(n).padStart(2, '0');
}

function textOf(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    return ['description', 'appearance', 'personality', 'origin', 'note']
      .map((k) => (String(value[k] ?? '').trim() ? `${k}：${String(value[k]).trim()}` : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function rollDice(spec = '1d20', rng = Math.random) {
  const m = /^\s*(\d{0,2})d(\d{1,5})([+-]\d{1,5})?\s*$/i.exec(String(spec));
  if (!m) return null;
  const count = Math.min(20, Math.max(1, Number(m[1] || 1)));
  const sides = Math.min(10000, Math.max(2, Number(m[2])));
  const mod = Number(m[3] || 0);
  let sum = 0;
  for (let i = 0; i < count; i++) sum += Math.floor(rng() * sides) + 1;
  return sum + mod;
}

/**
 * 把上下文摊平成「小写键 -> 字符串」。
 * @param {{char?:object, user?:object, group?:string|string[], vars?:object, globalVars?:object, state?:object, input?:string, lastMessage?:string, now?:number}} ctx
 */
export function macroValues(ctx = {}) {
  const now = new Date(Number.isFinite(ctx.now) ? ctx.now : Date.now());
  const char = ctx.char ?? {};
  const user = ctx.user ?? {};
  const groupText = Array.isArray(ctx.group)
    ? ctx.group.map((g) => (typeof g === 'string' ? g : g?.name ?? '')).filter(Boolean).join('、')
    : String(ctx.group ?? '').trim();

  const values = {
    char: textOf(char.name) || '角色',
    user: textOf(user.name) || '你',
    group: groupText || textOf(char.name) || '角色',
    description: textOf(char.description),
    personality: textOf(char.personality),
    scenario: textOf(char.scenario),
    persona: textOf(user.persona ?? user.description ?? ''),
    input: String(ctx.input ?? ''),
    original: String(ctx.input ?? ''),
    lastmessage: String(ctx.lastMessage ?? ''),
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    weekday: WEEKDAYS[now.getDay()],
    isotime: now.toISOString(),
    isodate: now.toISOString().slice(0, 10),
    datetime: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`,
  };
  values.username = values.user;
  values.charname = values.char;
  Object.defineProperty(values, '__vars', { value: ctx.vars ?? {}, enumerable: false });
  Object.defineProperty(values, '__globalVars', { value: ctx.globalVars ?? {}, enumerable: false });
  Object.defineProperty(values, '__state', { value: ctx.state ?? {}, enumerable: false });
  Object.defineProperty(values, '__rng', { value: typeof ctx.rng === 'function' ? ctx.rng : Math.random, enumerable: false });
  return values;
}

/** 处理 `{{#if expr}}...{{else}}...{{/if}}` 块（走零 eval 白名单求值）。 */
function evalIfBlocks(src, values) {
  if (!src.includes('{{#if')) return src;
  const scope = {
    ...values,
    ...(values.__globalVars ?? {}),
    ...(values.__vars ?? {}),
    ...(values.__state ?? {}),
    vars: values.__vars ?? {},
    global: values.__globalVars ?? {},
    state: values.__state ?? {},
  };
  let out = src;
  // 从内向外归约最多 8 层，防止病态嵌套
  // 从最内层不包含嵌套 {{#if}} 的块开始逐层归约，避免跨层误吞 {{else}} / {{/if}}
  for (let i = 0; i < 16 && out.includes('{{#if'); i++) {
    const next = out.replace(/\{\{#if\s+([^}]+)\}\}((?:(?!\{\{#if\b)[\s\S])*?)\{\{\/if\}\}/g, (_, cond, inner) => {
      const elseIdx = inner.indexOf('{{else}}');
      const yes = elseIdx >= 0 ? inner.slice(0, elseIdx) : inner;
      const no = elseIdx >= 0 ? inner.slice(elseIdx + 8) : '';
      const ok = evaluateCondition(cond, scope, { fallback: false });
      return ok ? yes : no;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * 替换文本里的 `{{macro}}` / `{{getvar::k}}` / `{{random::a::b}}` / `{{roll::1d20}}` / `{{#if ...}}`。
 */
export function applyMacros(text, ctx) {
  const src = String(text ?? '');
  if (!src.includes('{{')) return src;
  let values;
  if (ctx && ctx.__values === true) {
    values = ctx;
  } else {
    values = macroValues(ctx ?? {});
    Object.defineProperty(values, '__values', { value: true, enumerable: false });
  }
  const rng = values.__rng ?? Math.random;
  let out = evalIfBlocks(src, values);

  // 函数式双冒号宏：{{getvar::foo}} / {{getglobalvar::foo}} / {{random::a::b}} / {{roll::2d6}}
  out = out.replace(/\{\{\s*(getvar|getglobalvar|random|pick|roll)\s*::\s*([^}]+)\}\}/gi, (whole, fn, argRaw) => {
    const cmd = fn.toLowerCase();
    const arg = String(argRaw ?? '').trim();
    if (cmd === 'getvar') {
      const v = values.__vars?.[arg];
      return v === undefined || v === null ? '' : String(v);
    }
    if (cmd === 'getglobalvar') {
      const v = values.__globalVars?.[arg];
      return v === undefined || v === null ? '' : String(v);
    }
    if (cmd === 'random' || cmd === 'pick') {
      const choices = arg.split('::').map((s) => s.trim()).filter(Boolean);
      if (!choices.length) return '';
      return choices[Math.floor(rng() * choices.length) % choices.length];
    }
    if (cmd === 'roll') {
      const rolled = rollDice(arg, rng);
      return rolled === null ? whole : String(rolled);
    }
    return whole;
  });

  // 键值宏：{{char}} / {{user}} / {{group}} / {{time}} ...
  return out.replace(/\{\{\s*([a-zA-Z_][\w-]*)\s*\}\}/g, (whole, key) => {
    const v = values[String(key).toLowerCase()];
    return v === undefined || v === null ? whole : String(v);
  });
}

/** 对任意 JSON 结构里的字符串做宏替换（卡、世界书条目都能用）。 */
export function applyMacrosDeep(value, ctx) {
  const values = macroValues(ctx ?? {});
  Object.defineProperty(values, '__values', { value: true, enumerable: false });
  const walk = (node) => {
    if (typeof node === 'string') return applyMacros(node, values);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  return walk(value);
}
