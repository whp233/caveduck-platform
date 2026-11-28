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

/** 将单条原始条目归一化成 V3 + Eden 兼容形。 */
export function normalizeLoreEntry(raw = {}, index = 0) {
  if (!isPlainObject(raw)) return null;
  const triggerMode = String(raw.triggerMode ?? '').toLowerCase();
  const constant = raw.constant === true || triggerMode === 'always';
  const keys = toKeys(raw.keys ?? raw.keywords);
  const secondaryKeys = toKeys(raw.secondary_keys ?? raw.secondaryKeys);
  const content = String(raw.content ?? '').trim();
  const name = String(raw.name ?? raw.title ?? raw.comment ?? '').trim();
  return {
    ...raw,
    id: Number.isFinite(Number(raw.id)) ? Number(raw.id) : index,
    name,
    comment: String(raw.comment ?? name),
    keys,
    secondary_keys: secondaryKeys,
    content,
    enabled: raw.enabled !== false,
    constant,
    selective: raw.selective !== false && secondaryKeys.length > 0,
    case_sensitive: raw.case_sensitive === true || raw.caseSensitive === true,
    insertion_order: Number.isFinite(Number(raw.insertion_order))
      ? Number(raw.insertion_order)
      : (Number.isFinite(Number(raw.order)) ? Number(raw.order) : 100 + index),
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 10,
    position: typeof raw.position === 'string' && raw.position ? raw.position : 'before_char',
  };
}

/** 写回卡 `character_book` 前清理条目数组；空内容条目丢弃。 */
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
  const prevName = next.data.character_book?.name ?? '';
  next.data.character_book = {
    ...(isPlainObject(next.data.character_book) ? next.data.character_book : {}),
    name: name || prevName || `${next.data.name || '角色'} 世界书`,
    entries: normalized.map((e, i) => ({ ...e, id: i })),
  };
  return next;
}

function keyMatches(haystack, haystackLower, key, caseSensitive) {
  const k = String(key ?? '').trim();
  if (!k) return false;
  return caseSensitive ? haystack.includes(k) : haystackLower.includes(k.toLowerCase());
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
  const corpus = [...recent, String(input ?? '')].filter(Boolean).join('\n');
  const corpusLower = corpus.toLowerCase();
  const condScope = { state: state ?? {}, vars: vars ?? {}, ...(state ?? {}), ...(vars ?? {}) };

  const matched = [];
  for (const e of entries) {
    if (e.condition && !evaluateCondition(e.condition, condScope, { fallback: true })) continue;
    if (e.constant) {
      matched.push({ ...e, matchedKeys: ['*always'] });
      continue;
    }
    if (!corpus || !e.keys.length) continue;
    const primaryHits = e.keys.filter((k) => keyMatches(corpus, corpusLower, k, e.case_sensitive));
    if (!primaryHits.length) continue;
    if (e.selective && e.secondary_keys.length) {
      const secHits = e.secondary_keys.filter((k) => keyMatches(corpus, corpusLower, k, e.case_sensitive));
      if (!secHits.length) continue;
    }
    matched.push({ ...e, matchedKeys: primaryHits });
  }

  // 常驻在前，其余按优先级降序、插入顺序升序
  matched.sort((a, b) => (
    Number(b.constant) - Number(a.constant)
    || (b.priority - a.priority)
    || (a.insertion_order - b.insertion_order)
  ));

  const seenContent = new Set();
  const hits = [];
  let usedChars = 0;
  for (const m of matched) {
    const sig = m.content.trim();
    if (seenContent.has(sig)) continue;
    if (hits.length >= maxEntries) break;
    if (hits.length > 0 && usedChars + sig.length > maxChars) break;
    seenContent.add(sig);
    usedChars += sig.length;
    hits.push({
      name: m.name || m.keys[0] || `条目 #${m.id}`,
      content: m.content,
      constant: m.constant,
      matchedKeys: m.matchedKeys,
      source: m.source,
    });
  }
  return { hits, scannedChars: corpus.length };
}
