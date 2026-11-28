// 文本宏替换（SillyTavern / Tavo 那一套 `{{char}}` / `{{user}}`）。
//
// 为什么不放在前端：提示词检查器、CLI 导入、测试都走 core，放这里一处生效。
// 认不出来的宏原样保留 —— 宁可让模型看到 `{{unknown}}`，也不要静默吞掉用户写的占位符。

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

/**
 * 把上下文摊平成「小写键 -> 字符串」。
 * @param {{char?:object, user?:object, input?:string, lastMessage?:string, now?:number}} ctx
 */
export function macroValues(ctx = {}) {
  const now = new Date(Number.isFinite(ctx.now) ? ctx.now : Date.now());
  const char = ctx.char ?? {};
  const user = ctx.user ?? {};
  const values = {
    char: textOf(char.name) || '角色',
    user: textOf(user.name) || '你',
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
  // 常用别名
  values.username = values.user;
  values.charname = values.char;
  return values;
}

/**
 * 替换文本里的 `{{macro}}`。大小写不敏感，允许 `{{ macro }}`。
 * @param {string} text
 * @param {object|ReturnType<typeof macroValues>} ctx 传上下文对象或已摊平的值表
 */
export function applyMacros(text, ctx) {
  const src = String(text ?? '');
  if (!src.includes('{{')) return src;
  const values = ctx && ctx.__values === true ? ctx : { ...macroValues(ctx ?? {}), __values: true };
  return src.replace(/\{\{\s*([a-zA-Z_][\w-]*)\s*\}\}/g, (whole, key) => {
    const v = values[String(key).toLowerCase()];
    return v === undefined || v === null ? whole : String(v);
  });
}

/** 对任意 JSON 结构里的字符串做宏替换（卡、世界书条目都能用）。 */
export function applyMacrosDeep(value, ctx) {
  const values = { ...macroValues(ctx ?? {}), __values: true };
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
