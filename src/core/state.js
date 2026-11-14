// 状态栏：协议生成 / 输出解析 / 合并校验 / 模板渲染。
//
// 原站的三件套（docs/01-research.md §2）：
//   template  —— 作者写死的 HTML，模型碰不到
//   labels    —— txt_* 的文案，只有作者能改（模型改了也要被丢弃）
//   entries   —— 模型每轮只填这些变量的值
//
// 平台版把状态存在 chat.state_json（累积），每条消息的增量存在 message.state_patch_json。
// 解析失败/字段非法都「丢弃 + 记 warning」，绝不写坏界面。
export const STATE_FENCE = /```(?:state|json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```/gi;

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const asArray = (v) => (Array.isArray(v) ? v.map(String) : []);

const MAX_STRING = 200;          // 单个变量的长度上限：防止模型把整段小说塞进状态栏
const SCORE_MAX_STEP = 5;        // AFF_* / REL_* 单轮最多变动 5

/** 从卡里取出 widget 规格；没有 / 关闭 → null。 */
export function widgetSpec(card) {
  const w = card?.data?.extensions?.widget;
  if (!w || w.enabled === false || !w.template) return null;
  const stateVars = asArray(w.state_vars).length ? asArray(w.state_vars) : asArray(w.entry_names);
  return {
    enabled: true,
    id: w.id ?? null,
    template: String(w.template),
    labels: isPlainObject(w.labels) ? w.labels : {},
    entryLabels: isPlainObject(w.entry_labels) ? w.entry_labels : {},
    textVars: asArray(w.text_vars),
    stateVars,
    varDoc: isPlainObject(w.var_doc) ? w.var_doc : {},
  };
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------
function tryParseObject(s) {
  try {
    const v = JSON.parse(s);
    return isPlainObject(v) ? v : null;
  } catch {
    // 输出被截断的常见情况：补上缺的引号 / 右括号再试一次
    const repaired = repairTruncatedJson(s);
    if (repaired === s) return null;
    try {
      const v = JSON.parse(repaired);
      return isPlainObject(v) ? v : null;
    } catch {
      return null;
    }
  }
}

/** 只做一件事：把截断的 JSON 补齐（不开引号的场景最常出现在流式中断/长度截断）。 */
function repairTruncatedJson(s) {
  const stack = [];
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = s.replace(/[\s,]+$/, '');
  if (inStr) out += '"';
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i] === '{' ? '}' : ']';
  return out;
}

/**
 * 从模型输出里剥出状态块。
 * @returns {{ body:string, patch:object, found:boolean, errors:string[] }}
 */
export function splitState(raw) {
  const text = String(raw ?? '');
  const patch = {};
  const errors = [];
  const spans = [];
  let found = false;

  STATE_FENCE.lastIndex = 0;
  let m;
  while ((m = STATE_FENCE.exec(text))) {
    const inner = m[1].trim();
    if (!inner.startsWith('{')) continue;
    const obj = tryParseObject(inner);
    if (obj) {
      Object.assign(patch, obj);
      found = true;
      spans.push([m.index, m.index + m[0].length]);
    } else {
      errors.push(`状态块不是合法 JSON：${inner.slice(0, 80)}`);
    }
  }
  // 没闭合的 ```state（输出被截断）也算一次尝试
  if (!found && !spans.length) {
    const open = /```(?:state|json)[ \t]*\r?\n([\s\S]*)$/i.exec(text);
    if (open) {
      const obj = tryParseObject(open[1].trim());
      if (obj) {
        Object.assign(patch, obj);
        found = true;
        spans.push([open.index, text.length]);
      }
    }
  }

  let body = text;
  for (const [a, b] of spans.reverse()) body = body.slice(0, a) + body.slice(b);
  body = body.replace(/\n{3,}/g, '\n\n').trim();

  return { body, patch, found, errors };
}

// ---------------------------------------------------------------------------
// 合并与校验
// ---------------------------------------------------------------------------
function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function clampScore(prev, next) {
  const base = Number.isFinite(prev) ? prev : null;
  const n = Math.max(0, Math.min(100, next));
  if (base == null) return { value: n, warning: null };
  const delta = n - base;
  if (Math.abs(delta) <= SCORE_MAX_STEP) return { value: n, warning: null };
  const limited = base + Math.sign(delta) * SCORE_MAX_STEP;
  return { value: limited, warning: `单轮变化 ${delta} 超过 ${SCORE_MAX_STEP}，已夹到 ${limited}` };
}

/**
 * 合并一轮增量。
 * @param {object} prev 当前累积状态
 * @param {object} patch 模型给的增量
 * @param {object|null} spec widgetSpec
 * @returns {{ state:object, applied:object, dropped:Array<{key:string,reason:string}>, warnings:string[] }}
 */
export function mergeState(prev = {}, patch = {}, spec = null) {
  const state = { ...(prev ?? {}) };
  const applied = {};
  const dropped = [];
  const warnings = [];
  if (!isPlainObject(patch)) return { state, applied, dropped, warnings };

  const allowed = spec?.stateVars?.length ? new Set(spec.stateVars) : null;
  const dateChanged = patch.DATE !== undefined && String(patch.DATE) !== String(prev?.DATE ?? '');

  for (const [key, rawValue] of Object.entries(patch)) {
    // 先拦 txt_*：它是作者文案，即使不小心出现在字段表里也不许模型改
    if (key.startsWith('txt_')) {
      dropped.push({ key, reason: 'txt_* 是作者文案，模型不能改' });
      continue;
    }
    if (allowed && !allowed.has(key)) {
      dropped.push({ key, reason: '未在状态栏字段表里' });
      continue;
    }
    if (rawValue === null || rawValue === undefined) {
      dropped.push({ key, reason: 'null' });
      continue;
    }

    // 数值字段：允许 "42" 这种字符串，其余一律按字符串处理
    const numericField = key.startsWith('AFF_') || key.startsWith('REL_') || /^(NUM|COUNT)_/.test(key);
    let value = rawValue;

    if (typeof value === 'number' || (numericField && /^-?\d+(\.\d+)?$/.test(String(value).trim()))) {
      value = Number(value);
      if (!Number.isFinite(value)) {
        dropped.push({ key, reason: '不是有效数字' });
        continue;
      }
      if (key.startsWith('AFF_') || key.startsWith('REL_')) {
        const prevNum = Number(state[key]);
        const { value: clamped, warning } = clampScore(Number.isFinite(prevNum) ? prevNum : null, value);
        if (warning) warnings.push(`${key}：${warning}`);
        value = Math.round(clamped);
      }
    } else if (typeof value === 'boolean') {
      value = value ? '是' : '否';
    } else if (typeof value === 'object') {
      dropped.push({ key, reason: '不接受对象/数组' });
      continue;
    } else {
      value = String(value).trim();
      if (value.length > MAX_STRING) {
        warnings.push(`${key} 超过 ${MAX_STRING} 字，已截断`);
        value = value.slice(0, MAX_STRING);
      }
      if (value === '') {
        dropped.push({ key, reason: '空字符串' });
        continue;
      }
    }

    if (key === 'TIME') {
      const next = toMinutes(value);
      if (next == null) {
        dropped.push({ key, reason: 'TIME 不是 HH:MM' });
        continue;
      }
      const prevMin = state.TIME ? toMinutes(state.TIME) : null;
      if (prevMin != null && next < prevMin && !dateChanged) {
        dropped.push({ key, reason: `时间不能回退（${state.TIME} → ${value}）` });
        continue;
      }
      value = `${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`;
    }

    if (key === 'DATE') {
      value = String(value).trim();
      if (value.length > 40) {
        dropped.push({ key, reason: 'DATE 太长' });
        continue;
      }
    }

    state[key] = value;
    applied[key] = value;
  }

  return { state, applied, dropped, warnings };
}

// ---------------------------------------------------------------------------
// 协议 / 渲染
// ---------------------------------------------------------------------------
/**
 * 生成 post-history 里的状态协议。没有 widget 就返回空串。
 * @param {object|null} spec widgetSpec
 * @param {object} state 当前状态
 * @param {{example?:object, maxRules?:boolean}} opts
 */
export function buildStateProtocol(spec, state = {}, opts = {}) {
  if (!spec) return '';
  const vars = spec.stateVars.length ? spec.stateVars : Object.keys(state);
  const docLines = vars.map((v) => {
    const doc = spec.varDoc[v];
    return doc ? `  - ${v}：${doc}` : `  - ${v}`;
  });
  const example = opts.example ?? Object.fromEntries(
    vars.slice(0, 3).map((v) => [v, state[v] ?? (v.startsWith('AFF_') || v.startsWith('REL_') ? 10 : v === 'TIME' ? '22:35' : '…')]),
  );

  return [
    '【最后一步，必须执行】',
    '正文写完之后，另起一行输出一个 ```state 代码块，里面只放一个 JSON 对象。它是给界面上的状态栏用的，**不是剧情的一部分**。',
    '示例：',
    '```state',
    JSON.stringify(example),
    '```',
    '可用字段（没提到的字段可以省略，省略即沿用上一轮）：',
    ...docLines,
    '',
    `当前状态（上一轮的取值）：${JSON.stringify(state ?? {})}`,
    '',
    '规则：',
    '1. TIME 每轮都要给，且只能前进不能回退；只有换天才改 DATE。',
    '2. AFF_* / REL_* 是 0–100 的整数，单轮变化不超过 5。',
    '3. JSON 必须能被 JSON.parse 直接解析：不加注释、不加尾随逗号、不写解释文字。',
    '4. 正文里不要出现这段 JSON，也不要复述状态栏内容。',
    '5. 这一轮没有变化就只给 TIME。',
  ].join('\n');
}

/** 补抽用的提示词：只让模型把状态块吐出来。 */
export function buildExtractMessages(spec, body, state = {}) {
  const vars = spec?.stateVars?.length ? spec.stateVars.join(', ') : '(上一轮出现过的字段)';
  return [
    {
      role: 'system',
      content: [
        '你只做一件事：从给定文本里抽取状态栏字段，输出一个 JSON 对象，不要任何解释。',
        `字段：${vars}`,
        `当前状态：${JSON.stringify(state ?? {})}`,
        '只输出 JSON，不要代码块标记，不要多余文字。',
      ].join('\n'),
    },
    { role: 'user', content: String(body).slice(0, 4000) },
  ];
}

/** 解析补抽结果（模型可能还是包了代码块）。 */
export function parseExtractResult(text) {
  const t = String(text ?? '').trim();
  const direct = tryParseObject(t);
  if (direct) return direct;
  const fenced = /```(?:json|state)?[ \t]*\r?\n([\s\S]*?)```/i.exec(t);
  if (fenced) {
    const obj = tryParseObject(fenced[1].trim());
    if (obj) return obj;
  }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return tryParseObject(t.slice(start, end + 1));
  return null;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/**
 * 渲染状态栏。模型只能改「变量值」，txt_* 一律取 labels。
 * 模板是作者提供的 HTML，本地可信；插入的变量值一律转义。
 */
export function renderWidget(spec, state = {}) {
  if (!spec?.template) return '';
  const values = { ...(state ?? {}) };
  return spec.template.replace(/\{\{([A-Za-z_0-9]+)\}\}/g, (_full, key) => {
    if (key.startsWith('txt_')) {
      const label = spec.labels[key] ?? spec.entryLabels[key];
      return label == null ? '' : escapeHtml(label);
    }
    const v = values[key];
    return v == null ? '' : escapeHtml(v);
  });
}

/** 给前端用的状态摘要（键值对数组，顺序按字段表）。 */
export function stateSummary(spec, state = {}) {
  const keys = spec?.stateVars?.length ? spec.stateVars : Object.keys(state ?? {});
  return keys
    .filter((k) => {
      if (k.startsWith('txt_')) return false;
      const v = state?.[k];
      return v !== undefined && v !== null && String(v).trim() !== '';
    })
    .map((k) => ({ key: k, label: spec?.entryLabels?.[k] ?? k, value: state[k] }));
}
