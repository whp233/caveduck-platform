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
export const REGEX_SCOPES = ['all', 'user', 'char', 'reasoning', 'lorebook'];

// 灾难性回溯（ReDoS）启发式守卫（移植自 tavern-home/src/shared/regexSafety.ts）：
// 拦截 (X+)+ 等嵌套量词与 (a|aa)+ / (a|a?)+ 等歧义量化分支，防止导入卡把事件循环卡死。
const UNBOUNDED_QUANT = String.raw`(?:[+*]|\{\d+,\})`;
const NESTED_QUANT_RE = new RegExp(String.raw`\([^()]*${UNBOUNDED_QUANT}\)${UNBOUNDED_QUANT}`);
const QUANTIFIED_ALT_GROUP_RE = new RegExp(String.raw`\(([^()]*)\)${UNBOUNDED_QUANT}`, 'g');

function isAmbiguousAlternation(groupContent) {
  const alts = groupContent.split('|').map((s) => s.trim()).filter(Boolean);
  if (alts.length < 2) return false;
  if (alts.some((a) => a.length >= 2 && /[?*+]$/.test(a))) return true;
  for (let i = 0; i < alts.length; i++) {
    for (let j = i + 1; j < alts.length; j++) {
      if (alts[i].startsWith(alts[j]) || alts[j].startsWith(alts[i])) return true;
    }
  }
  return false;
}

export function isPatternUnsafe(find) {
  const s = String(find || '');
  if (s.length > 2000) return true;
  if (NESTED_QUANT_RE.test(s)) return true;
  QUANTIFIED_ALT_GROUP_RE.lastIndex = 0;
  let m;
  while ((m = QUANTIFIED_ALT_GROUP_RE.exec(s))) {
    if (m[1].includes('|') && isAmbiguousAlternation(m[1])) return true;
  }
  return false;
}

const ST_PLACEMENT_TO_SCOPE = {
  1: 'user',
  2: 'char',
  5: 'lorebook',
  6: 'reasoning',
};

const asText = (v) => String(v ?? '');

function normalizeScopes(rawScope, placement) {
  let list = [];
  if (Array.isArray(rawScope)) {
    list = rawScope.map((s) => String(s ?? '').trim().toLowerCase());
  } else if (typeof rawScope === 'string' && rawScope.trim()) {
    list = rawScope.split(/[,，|\s]+/).map((s) => s.trim().toLowerCase());
  } else if (Array.isArray(placement) && placement.length) {
    list = placement.map((p) => ST_PLACEMENT_TO_SCOPE[Number(p)]).filter(Boolean);
  }
  const valid = [...new Set(list.filter((s) => REGEX_SCOPES.includes(s)))];
  if (!valid.length || valid.includes('all')) return ['all'];
  return valid;
}

function normalizeTrim(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((s) => String(s ?? '')).filter((s) => s.length > 0);
}

/** 解析可选头部 "[display|char,lorebook/gi] find => replace"。 */
function parseInlineLine(line) {
  let rest = String(line ?? '');
  let phase = 'both';
  let scopes = ['all'];
  let rawFlags = '';

  const head = /^\s*\[([^\]]+)\]\s+([\s\S]+)$/.exec(rest);
  if (head) {
    const meta = head[1].trim();
    const slashAt = meta.indexOf('/');
    const left = (slashAt >= 0 ? meta.slice(0, slashAt) : meta).trim();
    const fl = slashAt >= 0 ? meta.slice(slashAt + 1).trim() : '';
    const tokens = left.split(/[|,，]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    let parsedPhase = '';
    const parsedScopes = [];
    let ok = true;
    for (const tok of tokens) {
      if (REGEX_PHASES.includes(tok) && !parsedPhase) parsedPhase = tok;
      else if (REGEX_SCOPES.includes(tok)) parsedScopes.push(tok);
      else ok = false;
    }
    const flagsOk = !fl || /^[gimsuy]+$/i.test(fl);
    if (ok && flagsOk && (tokens.length || fl)) {
      if (parsedPhase) phase = parsedPhase;
      if (parsedScopes.length) scopes = normalizeScopes(parsedScopes);
      rawFlags = fl;
      rest = head[2];
    }
  }

  const m = /^(.*?)\s*=>\s*(.*)$/.exec(rest);
  if (!m || !m[1].trim()) return null;
  const flags = [...new Set((rawFlags || 'g').toLowerCase().split('').filter((f) => REGEX_FLAGS.includes(f)))].join('') || 'g';
  return {
    name: '',
    find: m[1],
    replace: m[2],
    flags: flags.includes('g') ? flags : `${flags}g`,
    applyTo: phase,
    scopes,
    trim: [],
    enabled: true,
  };
}

/** 一条规则的形状归一；认不出来就返回 null（调用方过滤掉）。 */
export function normalizeRegexRule(input) {
  if (!input) return null;
  if (typeof input === 'string') return parseInlineLine(input);
  if (typeof input !== 'object') return null;
  let find = asText(input.find ?? input.findRegex ?? input.pattern ?? input.regex ?? '');
  if (!find) return null;
  let rawFlags = asText(input.flags ?? '');
  // 兼容 SillyTavern regex_scripts 的 "/pattern/flags" 写法
  if (find.startsWith('/') && find.length > 2) {
    const lastSlash = find.lastIndexOf('/');
    if (lastSlash > 0) {
      const tail = find.slice(lastSlash + 1);
      if (/^[gimsuy]*$/i.test(tail) && new Set(tail.toLowerCase()).size === tail.length) {
        find = find.slice(1, lastSlash);
        if (!rawFlags && tail) rawFlags = tail;
      }
    }
  }
  const flags = [...new Set((rawFlags || 'g').toLowerCase().split('').filter((f) => REGEX_FLAGS.includes(f)))].join('') || 'g';
  let phase = asText(input.applyTo ?? input.phase ?? '').toLowerCase();
  if (!phase) {
    if (input.markdownOnly && !input.promptOnly) phase = 'display';
    else if (input.promptOnly && !input.markdownOnly) phase = 'prompt';
    else phase = 'both';
  }
  const enabled = input.disabled === true ? false : input.enabled !== false;
  const scopes = normalizeScopes(input.scopes ?? input.scope, input.placement);
  const trim = normalizeTrim(input.trim ?? input.trimStrings);
  return {
    name: asText(input.name ?? input.scriptName ?? ''),
    find,
    replace: asText(input.replace ?? input.replaceString ?? input.replacement ?? ''),
    flags: flags.includes('g') ? flags : `${flags}g`,
    applyTo: REGEX_PHASES.includes(phase) ? phase : 'both',
    scopes,
    trim,
    enabled,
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

/** 合并卡级与全局规则时按关键字段去重，避免同一规则被连套两遍。 */
export function dedupeRegexRules(rules = []) {
  const out = [];
  const seen = new Set();
  for (const r of normalizeRegexRules(rules)) {
    const key = [
      r.find, r.flags, r.applyTo, (r.scopes ?? ['all']).join(','), r.replace, (r.trim ?? []).join('\u0001'),
    ].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** 格式化为单行文本（默认参数保持干净的 `find => replace`，高级参数自动加 `[...]` 头）。 */
export function formatRegexRule(rule) {
  const r = normalizeRegexRule(rule);
  if (!r) return '';
  const nonDefaultPhase = r.applyTo !== 'both';
  const nonDefaultScopes = !(r.scopes.length === 1 && r.scopes[0] === 'all');
  const sortedFlags = [...r.flags].sort().join('');
  const nonDefaultFlags = sortedFlags !== 'g';
  if (!nonDefaultPhase && !nonDefaultScopes && !nonDefaultFlags) {
    return `${r.find} => ${r.replace}`;
  }
  const parts = [];
  if (nonDefaultPhase) parts.push(r.applyTo);
  if (nonDefaultScopes) parts.push(r.scopes.join(','));
  const headLeft = parts.join('|');
  const head = nonDefaultFlags ? `${headLeft}/${r.flags}` : headLeft;
  return `[${head}] ${r.find} => ${r.replace}`;
}

function stripTrimStrings(text, trim = []) {
  let out = String(text ?? '');
  for (const t of trim) {
    if (t) out = out.split(t).join('');
  }
  return out;
}

function interpolateReplacement(template, match, captures, trim) {
  const cleanedMatch = stripTrimStrings(match, trim);
  const cleanedCaps = captures.map((c) => (c == null ? '' : stripTrimStrings(c, trim)));
  return String(template ?? '')
    .replace(/\{\{match\}\}/gi, cleanedMatch)
    .replace(/\$(\$|&|\d{1,2})/g, (full, tok) => {
      if (tok === '$') return '$';
      if (tok === '&') return cleanedMatch;
      const idx = Number(tok) - 1;
      return idx >= 0 && idx < cleanedCaps.length ? cleanedCaps[idx] : full;
    });
}

/**
 * 依次套用规则。单条写错不影响其它条。
 * @param {string} text
 * @param {Array} rules normalize 过的规则
 * @param {'prompt'|'display'} phase
 * @param {'all'|'user'|'char'|'reasoning'|'lorebook'} scope
 */
export function applyRegexRules(text, rules, phase = 'prompt', scope = 'all') {
  let out = String(text ?? '');
  if (!out || !Array.isArray(rules) || !rules.length) return out;
  const targetScope = REGEX_SCOPES.includes(scope) ? scope : 'all';
  for (const rule of rules) {
    if (!rule?.enabled || !rule.find) continue;
    if (rule.applyTo !== 'both' && rule.applyTo !== phase) continue;
    if (isPatternUnsafe(rule.find)) continue;
    const scopes = Array.isArray(rule.scopes) && rule.scopes.length ? rule.scopes : ['all'];
    if (targetScope !== 'all' && !scopes.includes('all') && !scopes.includes(targetScope)) continue;
    try {
      const re = new RegExp(rule.find, rule.flags);
      const hasTrim = Array.isArray(rule.trim) && rule.trim.length > 0;
      const hasMatchToken = /\{\{match\}\}/i.test(rule.replace ?? '');
      if (hasTrim || hasMatchToken) {
        out = out.replace(re, (match, ...args) => {
          // replace 回调末尾两个或三个参数是 offset, string[, groups]
          const hasGroups = args.length >= 3 && typeof args.at(-1) === 'object' && args.at(-1) !== null;
          const capCount = args.length - (hasGroups ? 3 : 2);
          const captures = args.slice(0, Math.max(0, capCount));
          return interpolateReplacement(rule.replace, match, captures, rule.trim ?? []);
        });
      } else {
        out = out.replace(re, rule.replace);
      }
    } catch { /* 非法正则跳过，别让一条规则炸掉整轮对话 */ }
  }
  return out;
}

/** 把规则安全地序列化给前端/设置文件（丢掉无法编译的）。 */
export function serializeRegexRules(rules = []) {
  return normalizeRegexRules(rules).filter((r) => {
    if (isPatternUnsafe(r.find)) return false;
    try {
      new RegExp(r.find, r.flags);
      return true;
    } catch {
      return false;
    }
  });
}
