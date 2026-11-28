// 正则改写规则（SillyTavern 的 regex scripts / Tavo 的「正则」）。
//
// 用途：把模型爱说的口癖改掉、把 `*动作*` 换成别的写法、把某些词在送模型前替换。
// 两个作用面：
//   prompt  —— 送进模型之前改（历史、世界书、人设、输入都算）
//   display —— 落库之后给用户看时改（原文不动，随时可关掉）
//
// 安全约束：只允许 JS 正则的 g/i/m/s/u/y 标志；非法表达式静默跳过（不炸整轮对话）。

export const REGEX_FLAGS = 'gimsuy';
export const REGEX_PHASES = ['prompt', 'display', 'both'];

const asText = (v) => String(v ?? '');

/** 一条规则的形状归一；认不出来就返回 null（调用方过滤掉）。 */
export function normalizeRegexRule(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    // "find => replace" 一行式
    const m = /^(.*?)\s*=>\s*(.*)$/.exec(input);
    if (!m) return null;
    return {
      name: '', find: m[1], replace: m[2], flags: 'g', applyTo: 'both', enabled: true,
    };
  }
  if (typeof input !== 'object') return null;
  const find = asText(input.find ?? input.pattern ?? input.regex ?? '');
  if (!find) return null;
  const rawFlags = asText(input.flags ?? 'g').toLowerCase();
  const flags = [...new Set(rawFlags.split('').filter((f) => REGEX_FLAGS.includes(f)))].join('') || 'g';
  const phase = asText(input.applyTo ?? input.phase ?? 'both').toLowerCase();
  return {
    name: asText(input.name ?? ''),
    find,
    replace: asText(input.replace ?? input.replacement ?? ''),
    flags: flags.includes('g') ? flags : `${flags}g`,
    applyTo: REGEX_PHASES.includes(phase) ? phase : 'both',
    enabled: input.enabled !== false,
  };
}

export function normalizeRegexRules(input) {
  if (!input) return [];
  const list = Array.isArray(input)
    ? input
    : (typeof input === 'string' ? input.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')) : []);
  const out = [];
  for (const raw of list) {
    const rule = normalizeRegexRule(raw);
    if (rule) out.push(rule);
  }
  return out;
}

/**
 * 依次套用规则。单条写错不影响其它条。
 * @param {string} text
 * @param {Array} rules normalize 过的规则
 * @param {'prompt'|'display'} phase
 */
export function applyRegexRules(text, rules, phase = 'prompt') {
  let out = String(text ?? '');
  if (!out || !Array.isArray(rules) || !rules.length) return out;
  for (const rule of rules) {
    if (!rule?.enabled || !rule.find) continue;
    if (rule.applyTo !== 'both' && rule.applyTo !== phase) continue;
    try {
      const re = new RegExp(rule.find, rule.flags);
      out = out.replace(re, rule.replace);
    } catch { /* 非法正则跳过，别让一条规则炸掉整轮对话 */ }
  }
  return out;
}

/** 把规则安全地序列化给前端/设置文件（丢掉无法编译的）。 */
export function serializeRegexRules(rules = []) {
  return normalizeRegexRules(rules).filter((r) => {
    try {
      new RegExp(r.find, r.flags);
      return true;
    } catch {
      return false;
    }
  });
}
