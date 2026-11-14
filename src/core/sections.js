// 角色卡的「12 段」结构 + 状态栏字段编辑。
//
// 为什么不用 chara_card_v3 的固定字段硬扛：
//   v3 只有 description / personality / scenario 这几个大口袋，原站的角色编辑器是 12 个语义段
//   （basic / appearance / backstory / personality / speech / habits / life / worldview /
//   relationship / secrets / guidelines / public-desc），带子字段。硬塞进 description 会丢结构，
//   也没法在提示词里按段控制顺序。
//
// 存法：`data.extensions.caveduck.sections = { <section>: { <field>: "文本" } }`。
// 空值不落库（保持卡片干净），导出成 PNG/CHARX 时随 extensions 一起走，SillyTavern 会原样保留。
export const SECTION_DEFS = [
  {
    key: 'basic',
    label: '基本信息',
    fields: [
      { key: 'identity', label: '身份', hint: '她是谁、在这做什么' },
      { key: 'age', label: '年龄' },
      { key: 'gender', label: '性别' },
      { key: 'height', label: '身高' },
    ],
  },
  { key: 'appearance', label: '外貌', fields: [{ key: 'text', label: '外貌描写', rows: 6 }] },
  { key: 'backstory', label: '过往', fields: [{ key: 'text', label: '经历', rows: 8 }] },
  {
    key: 'personality',
    label: '性格',
    fields: [
      { key: 'core', label: '核心', rows: 3 },
      { key: 'detail', label: '细节与矛盾', rows: 6 },
    ],
  },
  {
    key: 'speech',
    label: '说话方式',
    fields: [
      { key: 'style', label: '风格', rows: 3 },
      { key: 'catchphrases', label: '口头禅', rows: 2 },
      { key: 'voice', label: '声线', rows: 2 },
      { key: 'example', label: '台词示例', rows: 4 },
    ],
  },
  { key: 'habits', label: '习惯与小动作', fields: [{ key: 'text', label: '习惯', rows: 5 }] },
  { key: 'life', label: '日常', fields: [{ key: 'text', label: '作息与生活', rows: 5 }] },
  { key: 'worldview', label: '世界观', fields: [{ key: 'text', label: '立场与看法', rows: 5 }] },
  { key: 'relationship', label: '与玩家的关系', fields: [{ key: 'text', label: '关系', rows: 5 }] },
  {
    key: 'secrets',
    label: '秘密',
    fields: [
      { key: 'text', label: '秘密内容', rows: 5 },
      { key: 'trigger', label: '触发条件', hint: '什么时候才肯说 / 才暴露', rows: 3 },
    ],
  },
  {
    key: 'guidelines',
    label: '写作要求',
    fields: [
      { key: 'tone', label: '语气', rows: 2 },
      { key: 'narration', label: '叙述方式', rows: 2 },
      { key: 'pace', label: '节奏', rows: 2 },
      { key: 'ending', label: '收尾', rows: 2 },
      { key: 'nsfw', label: '边界', rows: 2 },
    ],
  },
  { key: 'publicDesc', label: '对外简介', fields: [{ key: 'text', label: '简介', hint: '列表页展示的那段', rows: 4 }] },
];

export const SECTION_KEYS = SECTION_DEFS.map((s) => s.key);

const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function blankSections() {
  const out = {};
  for (const def of SECTION_DEFS) {
    out[def.key] = {};
    for (const f of def.fields) out[def.key][f.key] = '';
  }
  return out;
}

/** 卡 → 12 段（缺的字段补空串，多的字段丢掉）。 */
export function readSections(card) {
  const stored = card?.data?.extensions?.caveduck?.sections;
  const out = blankSections();
  if (!isPlain(stored)) return out;
  for (const def of SECTION_DEFS) {
    const src = isPlain(stored[def.key]) ? stored[def.key] : null;
    if (!src) continue;
    for (const f of def.fields) {
      const v = src[f.key];
      if (typeof v === 'string') out[def.key][f.key] = v;
    }
  }
  return out;
}

/**
 * 写入 12 段（局部合并）。返回新的 card 对象，不修改入参。
 * 空字符串会从存储里删掉；整段都空则删掉这一段。
 */
export function writeSections(card, patch = {}) {
  const current = readSections(card);
  for (const [sk, fields] of Object.entries(patch ?? {})) {
    if (!SECTION_KEYS.includes(sk) || !isPlain(fields)) continue;
    const def = SECTION_DEFS.find((s) => s.key === sk);
    for (const [fk, raw] of Object.entries(fields)) {
      if (!def.fields.some((f) => f.key === fk)) continue;
      current[sk][fk] = String(raw ?? '');
    }
  }

  const stored = {};
  for (const def of SECTION_DEFS) {
    const seg = {};
    let any = false;
    for (const f of def.fields) {
      const v = String(current[def.key][f.key] ?? '').trim();
      if (v) { seg[f.key] = v; any = true; }
    }
    if (any) stored[def.key] = seg;
  }

  const next = structuredClone(card ?? {});
  next.data = next.data ?? {};
  next.data.extensions = isPlain(next.data.extensions) ? { ...next.data.extensions } : {};
  const caveduck = isPlain(next.data.extensions.caveduck) ? { ...next.data.extensions.caveduck } : {};
  if (Object.keys(stored).length) caveduck.sections = stored;
  else delete caveduck.sections;
  if (Object.keys(caveduck).length) next.data.extensions.caveduck = caveduck;
  else delete next.data.extensions.caveduck;
  return next;
}

/** 12 段 → 提示词里的一段（只输出非空字段，按段的定义顺序）。 */
export function renderSectionsBlock(card) {
  const sections = readSections(card);
  const lines = [];
  for (const def of SECTION_DEFS) {
    if (def.key === 'publicDesc') continue;        // 对外简介不进提示词：它是给列表页看的
    const rows = def.fields
      .map((f) => [f.label, String(sections[def.key][f.key] ?? '').trim()])
      .filter(([, v]) => v);
    if (!rows.length) continue;
    lines.push(`【${def.label}】`);
    for (const [label, v] of rows) {
      lines.push(def.fields.length === 1 ? v : `${label}：${v}`);
    }
  }
  return lines.join('\n');
}

/** 给编辑器用：每段是否有内容、共多少字。 */
export function sectionStats(card) {
  const sections = readSections(card);
  return SECTION_DEFS.map((def) => {
    const chars = def.fields.reduce((n, f) => n + String(sections[def.key][f.key] ?? '').length, 0);
    return { key: def.key, label: def.label, chars, filled: chars > 0 };
  });
}

// ---------------------------------------------------------------------------
// 状态栏（widget）编辑
// ---------------------------------------------------------------------------
export const WIDGET_LIMITS = { template: 60_000, vars: 80, label: 200 };

export class WidgetError extends Error {
  constructor(message) { super(message); this.name = 'WidgetError'; this.status = 400; }
}

/**
 * 写入 widget 配置。template 决定「有没有状态栏」，其余字段可选。
 * 返回新 card；传 { enabled:false } 或空 template 则删掉 widget。
 */
export function writeWidget(card, input = {}) {
  const prev = isPlain(card?.data?.extensions?.widget) ? card.data.extensions.widget : {};
  const next = { ...prev };

  if (input.template !== undefined) {
    const t = String(input.template ?? '');
    if (t.length > WIDGET_LIMITS.template) throw new WidgetError(`模板超过 ${WIDGET_LIMITS.template} 字符`);
    if (t.trim()) next.template = t;
    else delete next.template;
  }
  if (input.enabled !== undefined) next.enabled = !!input.enabled;
  if (input.labels !== undefined) {
    if (!isPlain(input.labels)) throw new WidgetError('labels 必须是对象');
    const labels = {};
    for (const [k, v] of Object.entries(input.labels)) {
      if (!k.startsWith('txt_')) continue;             // 只有 txt_* 允许做文案
      const val = String(v ?? '');
      if (val.length > WIDGET_LIMITS.label) throw new WidgetError(`${k} 文案太长`);
      if (val) labels[k] = val;
    }
    next.labels = labels;
  }
  if (input.stateVars !== undefined) {
    if (!Array.isArray(input.stateVars)) throw new WidgetError('stateVars 必须是数组');
    const vars = [...new Set(input.stateVars.map((v) => String(v ?? '').trim()).filter(Boolean))]
      .filter((v) => !v.startsWith('txt_'));
    if (vars.length > WIDGET_LIMITS.vars) throw new WidgetError(`字段超过 ${WIDGET_LIMITS.vars} 个`);
    next.state_vars = vars;
  }
  if (input.varDoc !== undefined) {
    if (!isPlain(input.varDoc)) throw new WidgetError('varDoc 必须是对象');
    const doc = {};
    for (const [k, v] of Object.entries(input.varDoc)) {
      const val = String(v ?? '').trim();
      if (val) doc[k] = val;
    }
    next.var_doc = doc;
  }

  const nextCard = structuredClone(card ?? {});
  nextCard.data = nextCard.data ?? {};
  nextCard.data.extensions = isPlain(nextCard.data.extensions) ? { ...nextCard.data.extensions } : {};
  const active = next.enabled !== false && String(next.template ?? '').trim();
  if (active) nextCard.data.extensions.widget = next;
  else delete nextCard.data.extensions.widget;
  return nextCard;
}
