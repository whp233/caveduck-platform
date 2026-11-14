// 角色卡：规范化 / 校验 / v1·v2 ↔ v3 转换 / 摘要。
//
// 单一真源是 chara_card_v3。生态里的历史格式有三种，全部先归一化再用：
//   v3:  { spec:'chara_card_v3', spec_version:'3.0', data:{...} }
//   v2:  { spec:'chara_card_v2', spec_version:'2.0', data:{...} }
//   v1:  平铺（没有 spec，name/description 直接在根上）
// 归一化是「只补不丢」：未知字段原样保留，缺的字段补空值，类型不对的尽量纠正并记 warnings。
export const SPEC_V3 = 'chara_card_v3';
export const SPEC_V2 = 'chara_card_v2';

/** 三个 spec 共有的字符串字段。 */
export const STRING_FIELDS = [
  'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
  'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version',
];

/** v3 才有的字符串字段。 */
export const V3_STRING_FIELDS = ['nickname'];

/** 数组字段（元素是字符串）。 */
export const LIST_FIELDS = ['tags', 'alternate_greetings'];

/** v3 才有的数组字段。 */
export const V3_LIST_FIELDS = ['group_only_greetings'];

/** 导出成 v2 时会丢掉的东西（有损转换，调用方要能提示用户）。 */
export const V2_LOSSY_FIELDS = ['nickname', 'group_only_greetings', 'assets', 'creator_notes_multilingual', 'source'];

/** 卡里所有纯文本字段：用来算 token / 摘要。 */
export const TEXT_FIELDS = [
  'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
  'creator_notes', 'system_prompt', 'post_history_instructions',
];

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 空卡：v3 骨架，可直接被 SillyTavern 读。 */
export function blankCard(name = '') {
  return {
    spec: SPEC_V3,
    spec_version: '3.0',
    data: {
      name,
      nickname: '',
      description: '',
      personality: '',
      scenario: '',
      first_mes: '',
      mes_example: '',
      creator_notes: '',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      group_only_greetings: [],
      character_book: null,
      tags: [],
      creator: '',
      character_version: '',
      assets: [],
      extensions: {},
    },
  };
}

/** 判断卡是哪种 spec。返回 'v3' | 'v2' | 'v1' | 'unknown'。 */
export function detectSpec(raw) {
  if (!isPlainObject(raw)) return 'unknown';
  const spec = typeof raw.spec === 'string' ? raw.spec.toLowerCase() : '';
  if (spec) {
    if (spec.includes('v3')) return 'v3';
    if (spec.includes('v2')) return 'v2';
    return 'unknown';
  }
  if (isPlainObject(raw.data) && (raw.data.name || raw.data.description)) return 'v2';
  if (raw.name || raw.description || raw.first_mes) return 'v1';
  return 'unknown';
}

function asString(v, warnings, field) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') {
    warnings.push(`${field} 是 ${typeof v}，已转成字符串`);
    return String(v);
  }
  warnings.push(`${field} 类型是 ${Array.isArray(v) ? 'array' : typeof v}，已丢弃`);
  return '';
}

function asStringList(v, warnings, field) {
  if (v == null) return [];
  if (typeof v === 'string') {
    const parts = field === 'tags' ? v.split(/[,，\n]/) : [v];
    warnings.push(`${field} 是字符串，已转成数组`);
    return parts.map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(v)) {
    warnings.push(`${field} 不是数组，已丢弃`);
    return [];
  }
  return v.map((x) => (typeof x === 'string' ? x.trim() : asString(x, warnings, field))).filter(Boolean);
}

/** 世界书：保留未知字段，只把 entries 规范化到能直接用的形状。 */
export function normalizeBook(book, warnings = []) {
  if (book == null) return null;
  if (Array.isArray(book)) {
    warnings.push('character_book 直接是数组，已包成 { entries }');
    book = { entries: book };
  }
  if (!isPlainObject(book)) {
    warnings.push('character_book 不是对象，已丢弃');
    return null;
  }
  const rawEntries = Array.isArray(book.entries) ? book.entries : [];
  const entries = rawEntries.filter((e) => isPlainObject(e)).map((e, i) => ({
    ...e,
    keys: asStringList(e.keys ?? e.keywords, warnings, 'character_book.keys'),
    content: asString(e.content, warnings, 'character_book.content'),
    enabled: e.enabled !== false,
    constant: e.constant === true,
    selective: e.selective !== false,
    case_sensitive: e.case_sensitive === true,
    insertion_order: Number.isFinite(e.insertion_order) ? e.insertion_order
      : Number.isFinite(e.order) ? e.order : 100,
    priority: Number.isFinite(e.priority) ? e.priority : 10,
    name: asString(e.name ?? e.comment, warnings, 'character_book.name'),
    comment: asString(e.comment, warnings, 'character_book.comment'),
    secondary_keys: asStringList(e.secondary_keys, warnings, 'character_book.secondary_keys'),
    id: Number.isFinite(e.id) ? e.id : i,
    position: typeof e.position === 'string' ? e.position : 'before_char',
    extensions: isPlainObject(e.extensions) ? e.extensions : {},
  }));
  return { ...book, entries };
}

function normalizeAssets(list, warnings) {
  if (list == null) return [];
  if (!Array.isArray(list)) {
    warnings.push('assets 不是数组，已丢弃');
    return [];
  }
  return list.filter((a) => isPlainObject(a)).map((a) => ({
    ...a,
    type: typeof a.type === 'string' ? a.type : 'icon',
    name: typeof a.name === 'string' ? a.name : '',
    uri: typeof a.uri === 'string' ? a.uri : '',
    ext: typeof a.ext === 'string' ? a.ext : '',
  }));
}

/**
 * 归一化成 v3。
 * @returns {{ card: object, spec: string, fromNested: boolean, warnings: string[] }}
 */
export function normalizeCard(raw, { defaultName = '未命名', specVersion = '3.0' } = {}) {
  if (!isPlainObject(raw)) throw new TypeError('角色卡必须是 JSON 对象');
  let input = raw;
  if (!isPlainObject(input.data) && isPlainObject(input.card)) input = input.card;   // {card:{...}} 包裹

  const spec = detectSpec(input);
  const src = isPlainObject(input.data) && !Array.isArray(input.data) ? input.data : input;
  const warnings = [];

  // 一份 JSON 是不是「卡」的判断：至少得有一个内容字段，否则就是别的配置文件走错了门
  const CONTENT_HINTS = ['name', 'description', 'first_mes', 'personality', 'mes_example', 'scenario', 'system_prompt', 'character_book'];
  const looksLikeCard = CONTENT_HINTS.some((f) => {
    const v = src[f];
    if (typeof v === 'string') return v.trim().length > 0;
    return isPlainObject(v) || Array.isArray(v);
  });
  if (!looksLikeCard) throw new Error('这不像一张角色卡（名字 / 描述 / 开场白全都没有）');

  const data = {};
  for (const [k, v] of Object.entries(src)) if (k !== 'data') data[k] = v;

  for (const f of STRING_FIELDS) data[f] = asString(src[f], warnings, f);
  for (const f of V3_STRING_FIELDS) data[f] = asString(src[f], warnings, f);
  for (const f of LIST_FIELDS) data[f] = asStringList(src[f], warnings, f);
  for (const f of V3_LIST_FIELDS) data[f] = asStringList(src[f], warnings, f);
  data.tags = [...new Set(data.tags)];
  data.character_book = normalizeBook(src.character_book, warnings);
  data.assets = normalizeAssets(src.assets, warnings);
  data.extensions = isPlainObject(src.extensions) ? src.extensions : {};
  if (!data.name.trim()) data.name = defaultName;

  const card = { spec: SPEC_V3, spec_version: specVersion, data };
  for (const [k, v] of Object.entries(input)) {
    if (k === 'spec' || k === 'spec_version' || k === 'data' || k === 'card') continue;
    card[k] = v;
  }
  return { card, spec, fromNested: src !== input, warnings };
}

/** 校验（已归一化的卡）。errors 会让导入失败，warnings 只是提示。 */
export function validateCard(card) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(card)) return { ok: false, errors: ['卡不是对象'], warnings };
  if (card.spec !== SPEC_V3) warnings.push(`spec 不是 ${SPEC_V3}（${card.spec ?? '缺失'}），仍按 v3 处理`);
  const d = card.data;
  if (!isPlainObject(d)) {
    errors.push('缺少 data 对象');
    return { ok: false, errors, warnings };
  }
  if (!String(d.name ?? '').trim()) errors.push('名字为空');
  if (!String(d.description ?? '').trim()) warnings.push('没有角色描述（description）');
  if (!String(d.first_mes ?? '').trim()) warnings.push('没有开场白（first_mes）');
  if (!Array.isArray(d.tags) || d.tags.length === 0) warnings.push('没有标签');
  const total = TEXT_FIELDS.reduce((n, f) => n + String(d[f] ?? '').length, 0)
    + String(d.alternate_greetings?.[0] ?? '').length;
  if (total > 200_000) warnings.push(`卡文本 ${total} 字，超出常见模型上下文，进提示词前必须裁剪`);
  return { ok: errors.length === 0, errors, warnings };
}

export function cardName(card, fallback = '') {
  const n = card?.data?.name || card?.name;
  return typeof n === 'string' && n.trim() ? n.trim() : fallback;
}

/** 列表页 / 详情页要的摘要。 */
export function cardSummary(card, { excerpt = 160 } = {}) {
  const d = card?.data ?? {};
  const sections = {};
  for (const f of TEXT_FIELDS) sections[f] = String(d[f] ?? '').length;
  const book = d.character_book;
  return {
    name: cardName(card, '未命名'),
    nickname: d.nickname ?? '',
    spec: card?.spec ?? '',
    tags: Array.isArray(d.tags) ? d.tags : [],
    creator: d.creator ?? '',
    characterVersion: d.character_version ?? '',
    excerpt: String(d.description ?? '').replace(/\s+/g, ' ').slice(0, excerpt),
    sections,
    chars: Object.values(sections).reduce((a, b) => a + b, 0),
    greetingCount: Array.isArray(d.alternate_greetings) ? d.alternate_greetings.length : 0,
    bookEntries: Array.isArray(book?.entries) ? book.entries.length : 0,
    assetCount: Array.isArray(d.assets) ? d.assets.length : 0,
  };
}

/** 转 v2（给只认 v2 的工具）。有损：见 V2_LOSSY_FIELDS。 */
export function toV2(card) {
  const { card: v3 } = normalizeCard(card);
  const data = {};
  for (const f of [...STRING_FIELDS, ...LIST_FIELDS, 'character_book', 'extensions']) {
    data[f] = v3.data[f];
  }
  return { spec: SPEC_V2, spec_version: '2.0', data };
}

/** 转 v3（幂等）。 */
export function toV3(card) {
  return normalizeCard(card).card;
}

/**
 * 用补丁合并卡（编辑器保存用）。只做浅合并 + 归一化，
 * 数组字段整体替换（改开场白就是替换整个列表，语义最直白）。
 */
export function mergeCard(card, patch = {}) {
  const base = normalizeCard(card).card;
  const nextData = { ...base.data, ...(patch.data ?? patch) };
  return normalizeCard({ ...base, data: nextData }).card;
}
