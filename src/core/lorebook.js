// 世界书 / User Notes 关键词激活引擎（纯逻辑）。
//
// 同时兼容两套结构：
//   1. chara_card_v3 character_book.entries / world.lorebook.entries
//      ({ id, name, keys, secondary_keys, content, enabled, constant, selective, case_sensitive, insertion_order, priority })
//   2. Eden User Notes ({ title, triggerMode: 'always'|'keyword', keywords, content, enabled })
//
// 纯函数，不碰库；既能在拼装每轮提示词时计算命中条目，也能在编辑器里直接规范化保存。
import { isPlainObject } from './json.js';
import { evaluateCondition } from './conditionExpr.js';
import { isPatternUnsafe } from './regex.js';

export const LOREBOOK_DEFAULTS = {
  scanDepth: 4,
  maxEntries: 12,
  maxChars: 4000,
  maxKeys: 30,
};

function toKeys(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, LOREBOOK_DEFAULTS.maxKeys);
  if (typeof raw === 'string') return raw.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean).slice(0, LOREBOOK_DEFAULTS.maxKeys);
  return [];
}

function finiteNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeSelectiveLogic(raw = {}) {
  const v = raw.selectiveLogic ?? raw.selective_logic;
  if (v === 1 || String(v).toUpperCase() === 'NOT_ALL') return 'NOT_ALL';
  if (v === 2 || String(v).toUpperCase() === 'NOT_ANY') return 'NOT_ANY';
  if (v === 3 || String(v).toUpperCase() === 'AND_ALL') return 'AND_ALL';
  return 'AND_ANY';
}

/** 将单条原始条目归一化成 V3 + Eden 兼容形。 */
export function normalizeLoreEntry(raw = {}, index = 0) {
  if (!isPlainObject(raw)) return null;
  const triggerMode = String(raw.triggerMode ?? '').toLowerCase();
  const constant = raw.constant === true || triggerMode === 'always';
  const keys = toKeys(raw.keys ?? raw.keywords);
  const secondaryKeys = toKeys(raw.secondary_keys ?? raw.secondaryKeys);
  const content = String(raw.content ?? '').trim();
  const name = String(raw.name ?? raw.title ?? raw.comment ?? '').trim();
  const rawId = finiteNum(raw.id);
  const rawOrder = finiteNum(raw.insertion_order) ?? finiteNum(raw.order);
  const rawPriority = finiteNum(raw.priority);
  return {
    ...raw,
    id: rawId ?? index,
    name,
    comment: String(raw.comment ?? name),
    keys,
    secondary_keys: secondaryKeys,
    content,
    enabled: raw.enabled !== false,
    constant,
    selective: raw.selective !== false && secondaryKeys.length > 0,
    selective_logic: normalizeSelectiveLogic(raw),
    case_sensitive: raw.case_sensitive === true || raw.caseSensitive === true,
    match_whole_words: raw.match_whole_words !== undefined
      ? Boolean(raw.match_whole_words)
      : (raw.matchWholeWords !== undefined ? Boolean(raw.matchWholeWords) : undefined),
    use_regex: raw.use_regex === true || raw.useRegex === true,
    prevent_recursion: raw.prevent_recursion === true || raw.preventRecursion === true,
    exclude_recursion: raw.exclude_recursion === true || raw.excludeRecursion === true,
    insertion_order: rawOrder ?? (100 + index),
    priority: rawPriority ?? 10,
    position: typeof raw.position === 'string' && raw.position ? raw.position : 'before_char',
  };
}

/** 写回卡 `character_book` 前清理条目数组；空内容条目丢弃，尽可能保留既有唯一 id。 */
export function writeCharacterBook(card, entries = [], { name = '' } = {}) {
  const normalized = (Array.isArray(entries) ? entries : [])
    .map((e, i) => normalizeLoreEntry(e, i))
    .filter((e) => e && e.content);

  const next = structuredClone(card ?? {});
  next.data = next.data ?? {};
  if (!normalized.length) {
    next.data.character_book = null;
    return next;
  }
  const seenIds = new Set();
  let seq = 0;
  const deduped = normalized.map((e) => {
    let id = e.id;
    if (id == null || seenIds.has(id)) {
      while (seenIds.has(seq)) seq++;
      id = seq++;
    }
    seenIds.add(id);
    return { ...e, id };
  });
  const prevName = next.data.character_book?.name ?? '';
  next.data.character_book = {
    ...(isPlainObject(next.data.character_book) ? next.data.character_book : {}),
    name: name || prevName || `${next.data.name || '角色'} 世界书`,
    entries: deduped,
  };
  return next;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keyMatches(haystack, haystackLower, key, { caseSensitive = false, wholeWord = undefined, useRegex = false } = {}) {
  const k = String(key ?? '').trim();
  if (!k) return false;

  const regexMatch = k.length >= 2 && k.startsWith('/') ? /^\/([\s\S]+)\/([a-z]*)$/i.exec(k) : null;
  if (regexMatch || useRegex) {
    const pattern = regexMatch ? regexMatch[1] : k;
    if (!pattern || pattern.length > 200 || isPatternUnsafe(pattern)) return false;
    const rawFlags = regexMatch ? regexMatch[2] : (caseSensitive ? '' : 'i');
    const cleanFlags = [...new Set([...rawFlags].filter((f) => f === 'i' || f === 'm' || f === 's' || f === 'u'))].join('');
    try {
      return new RegExp(pattern, cleanFlags).test(haystack);
    } catch {
      return false;
    }
  }

  const isAsciiWord = /^[A-Za-z0-9_]+$/.test(k);
  if (wholeWord === true || (wholeWord !== false && isAsciiWord)) {
    const pat = `(?<![A-Za-z0-9_])${escapeRegex(k)}(?![A-Za-z0-9_])`;
    try {
      return new RegExp(pat, caseSensitive ? '' : 'i').test(haystack);
    } catch { /* fall through */ }
  }
  return caseSensitive ? haystack.includes(k) : haystackLower.includes(k.toLowerCase());
}

function secondarySatisfied(logic, secKeys, secHitsCount) {
  switch (logic) {
    case 'AND_ALL': return secHitsCount === secKeys.length;
    case 'NOT_ANY': return secHitsCount === 0;
    case 'NOT_ALL': return secHitsCount < secKeys.length;
    case 'AND_ANY':
    default: return secHitsCount > 0;
  }
}

export function evaluateLoreCondition(entry, { state = {}, vars = {} } = {}) {
  const cond = String(entry?.condition ?? '').trim();
  if (!cond) return true;
  const scope = { ...(vars ?? {}), ...(state ?? {}), state: state ?? {}, vars: vars ?? {} };
  return evaluateCondition(cond, scope, { fallback: false });
}

export function budgetLoreHits(matched = [], {
  maxEntries = LOREBOOK_DEFAULTS.maxEntries,
  maxChars = LOREBOOK_DEFAULTS.maxChars,
} = {}) {
  const seenContent = new Set();
  const hits = [];
  let usedChars = 0;
  for (const m of matched) {
    const sig = String(m?.content ?? '').trim();
    if (!sig || seenContent.has(sig)) continue;
    if (hits.length >= maxEntries) break;
    if (hits.length > 0 && usedChars + sig.length > maxChars) continue;
    seenContent.add(sig);
    usedChars += sig.length;
    hits.push({
      name: m.name || m.keys?.[0] || `条目 #${m.id ?? hits.length}`,
      content: m.content,
      constant: Boolean(m.constant),
      matchedKeys: Array.isArray(m.matchedKeys) ? m.matchedKeys : [],
      source: m.source || 'card',
      position: m.position === 'after_history' ? 'after_history' : 'before_char',
      ...(m.condition ? { condition: m.condition } : {}),
      ...(m.score !== undefined ? { score: m.score } : {}),
    });
  }
  return hits;
}

export function mergeLoreHits({
  keywordHits = [], semanticHits = [], state = {}, vars = {},
  maxEntries = LOREBOOK_DEFAULTS.maxEntries, maxChars = LOREBOOK_DEFAULTS.maxChars,
} = {}) {
  const filteredSemantic = (Array.isArray(semanticHits) ? semanticHits : [])
    .filter((h) => h && evaluateLoreCondition(h, { state, vars }));
  return budgetLoreHits([...(Array.isArray(keywordHits) ? keywordHits : []), ...filteredSemantic], {
    maxEntries, maxChars,
  });
}

/** 从卡的 character_book 与挂接的 world.lorebook 合并条目清单。 */
export function collectLoreEntries(card = null, world = null) {
  const out = [];
  const pushFrom = (list, source) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const e = normalizeLoreEntry(list[i], out.length);
      if (!e || !e.enabled || !e.content) continue;
      out.push({ ...e, source });
    }
  };
  pushFrom(world?.lorebook?.entries ?? (Array.isArray(world?.lorebook) ? world.lorebook : []), 'world');
  pushFrom(card?.data?.character_book?.entries ?? (Array.isArray(card?.data?.character_book) ? card.data.character_book : []), 'card');
  return out;
}

/**
 * 根据最近几轮历史与本轮用户输入激活世界书条目。
 *
 * @returns {{ hits: Array<{name:string, content:string, constant:boolean, matchedKeys:string[], source:string}>, scannedChars: number }}
 */
export function matchLorebook({
  card = null,
  world = null,
  input = '',
  history = [],
  state = {},
  vars = {},
  scanDepth = LOREBOOK_DEFAULTS.scanDepth,
  maxEntries = LOREBOOK_DEFAULTS.maxEntries,
  maxChars = LOREBOOK_DEFAULTS.maxChars,
} = {}) {
  const entries = collectLoreEntries(card, world);
  if (!entries.length) return { hits: [], scannedChars: 0 };

  const recent = (Array.isArray(history) ? history : [])
    .slice(-Math.max(0, scanDepth))
    .map((m) => String(m?.body ?? m?.content ?? ''))
    .filter(Boolean);
  let corpus = [...recent, String(input ?? '')].filter(Boolean).join('\n');
  let corpusLower = corpus.toLowerCase();

  const matched = [];
  const matchedIdx = new Set();

  for (let pass = 0; pass < 3; pass++) {
    const newContents = [];
    for (let i = 0; i < entries.length; i++) {
      if (matchedIdx.has(i)) continue;
      const e = entries[i];
      if (pass > 0 && e.exclude_recursion) continue;
      if (!evaluateLoreCondition(e, { state, vars })) continue;
      if (e.constant) {
        matchedIdx.add(i);
        matched.push({ ...e, matchedKeys: ['*always'] });
        if (!e.prevent_recursion) newContents.push(e.content);
        continue;
      }
      if (!corpus || !e.keys.length) continue;
      const matchOpts = {
        caseSensitive: e.case_sensitive,
        wholeWord: e.match_whole_words,
        useRegex: e.use_regex,
      };
      const primaryHits = e.keys.filter((k) => keyMatches(corpus, corpusLower, k, matchOpts));
      if (!primaryHits.length) continue;
      if (e.selective && e.secondary_keys.length) {
        const secHits = e.secondary_keys.filter((k) => keyMatches(corpus, corpusLower, k, matchOpts));
        if (!secondarySatisfied(e.selective_logic, e.secondary_keys, secHits.length)) continue;
      }
      matchedIdx.add(i);
      matched.push({ ...e, matchedKeys: primaryHits });
      if (!e.prevent_recursion) newContents.push(e.content);
    }
    if (!newContents.length) break;
    corpus = `${corpus}\n${newContents.join('\n')}`;
    corpusLower = corpus.toLowerCase();
  }

  // 常驻在前，其余按优先级降序、插入顺序升序
  matched.sort((a, b) => (
    Number(b.constant) - Number(a.constant)
    || (b.priority - a.priority)
    || (a.insertion_order - b.insertion_order)
  ));

  const hits = budgetLoreHits(matched, { maxEntries, maxChars });
  return { hits, scannedChars: corpus.length };
}
