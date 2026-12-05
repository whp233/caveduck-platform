// 提示词管线：把「卡 + 世界 + 记忆 + 历史 + 状态协议 + 当前输入」拼成一次请求。
//
// 设计要点（docs/02-plan.md §4）：
//   1. 段是固定的、有名字的，顺序写死 —— 好测、好在检查器里展示。
//   2. 每段有优先级；超预算时从**优先级最低**的开始丢，历史和输入永远最后动。
//   3. 输出结构统一：system（前置块）+ history + postHistory + input。
//      post-history 单独出来是因为「放在历史末尾」的状态协议遵从率明显更高（实测 83% vs 60%）。
import { estimateTokens, estimateMessage, MESSAGE_OVERHEAD } from './tokens.js';
import { cardName } from './card.js';
import { renderSectionsBlock } from './sections.js';
import { applyMacros } from './macros.js';
import { applyRegexRules } from './regex.js';
import { renderDirectorBlock } from './director.js';
import { renderGroupRosterBlock } from './group.js';

/** 拼装顺序（也是检查器里的展示顺序）。 */
export const SEGMENT_ORDER = [
  'system_base', 'writing_rules', 'world', 'character',
  'persona', 'memory', 'retrieval', 'history', 'post_history', 'input',
];

/** 越高越舍不得丢。 */
export const PRIORITY = {
  input: 100,
  post_history: 95,
  system_base: 90,
  character: 85,
  persona: 83,
  memory: 82,
  retrieval: 78,
  lorebook: 76,
  world: 74,
  director: 72,
  history: 60,
  writing_rules: 50,
};

export const DEFAULT_BUDGET = 12_000;

export const SYSTEM_BASE = [
  '你在一场持续的互动叙事里扮演场景中的人物，并负责旁白。',
  '只输出角色该说的话与旁白，不解释规则、不跳出戏、不评价用户，也不替用户做决定。',
  '人物有记忆、有习惯、有不愿被触碰的地方；他们不会因为用户要求而改变性格。',
].join('\n');

export const DEFAULT_RULES = [
  '写作规则：',
  '1. 用户用第二人称（你），其他角色用第三人称；不写用户的心理活动。',
  '2. 每轮 180–400 字，写一个完整节拍：动作、对白、微表情、环境细节，不做清单式罗列。',
  '3. 对白用「」；旁白不写「他心想」这类解释句。',
  '4. 不用总结句收尾，把下一步留给用户。',
  '5. 不出现「作为一个 AI」「以下是回复」这类元话语。',
].join('\n');

const block = (title, body) => (body && String(body).trim() ? `【${title}】\n${String(body).trim()}` : '');

/** 角色卡 → 提示词块。角色卡的所有正文段落都在这里出场。 */
export function renderCardBlock(card) {
  const d = card?.data ?? {};
  const name = cardName(card, '角色');
  const parts = [`角色：${name}`];
  if (d.nickname) parts.push(`别称：${d.nickname}`);
  if (String(d.personality ?? '').trim()) parts.push(`性格：${d.personality.trim()}`);
  if (String(d.description ?? '').trim()) parts.push(`设定：\n${d.description.trim()}`);
  if (String(d.scenario ?? '').trim()) parts.push(`当前场景：\n${d.scenario.trim()}`);
  // 12 段结构（extensions.caveduck.sections）按段渲染，放在大口袋字段之后
  const sectionsBlock = renderSectionsBlock(card);
  if (sectionsBlock) parts.push(sectionsBlock);
  if (String(d.mes_example ?? '').trim()) parts.push(`示例对话（只学语气与节奏，不要照抄内容）：\n${d.mes_example.trim()}`);
  if (String(d.system_prompt ?? '').trim()) parts.push(d.system_prompt.trim());
  return block(name, parts.join('\n\n'));
}

export function renderWorldBlock(world, hits = []) {
  if (!world && !hits.length) return '';
  const parts = [];
  if (world) {
    const head = [world.name, world.description].filter((x) => String(x ?? '').trim()).join('\n');
    if (head) parts.push(head);
  }
  for (const h of hits) {
    const text = typeof h === 'string' ? h : (h?.content ?? '');
    if (String(text ?? '').trim()) parts.push(`- ${String(text).trim()}`);
  }
  return block('世界设定', parts.join('\n'));
}

export function renderLorebookBlock(hits = []) {
  if (!hits?.length) return '';
  const lines = hits
    .map((h) => (typeof h === 'string' ? h : h?.content ?? ''))
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
    .map((t) => `- ${t}`);
  return lines.length ? block('触发设定', lines.join('\n')) : '';
}

export function renderPersonaBlock(persona) {
  if (!persona) return '';
  const parts = [];
  if (persona.name) parts.push(`名字：${persona.name}`);
  const p = persona.persona ?? persona;
  for (const key of ['description', 'appearance', 'personality', 'origin', 'note']) {
    if (String(p?.[key] ?? '').trim()) parts.push(`${key}：${String(p[key]).trim()}`);
  }
  return parts.length ? block('用户角色', parts.join('\n')) : '';
}

export function renderMemoryBlock(memory) {
  if (!memory) return '';
  const parts = [];
  if (String(memory.summary ?? '').trim()) parts.push(`前情摘要：\n${String(memory.summary).trim()}`);
  const locked = (memory.locked ?? []).filter((x) => String(x ?? '').trim());
  if (locked.length) parts.push(`必须遵守的笔记：\n${locked.map((x) => `- ${String(x).trim()}`).join('\n')}`);
  const keyMoments = (memory.keyMoments ?? [])
    .map((m) => (typeof m === 'string' ? m : m?.content ?? ''))
    .map((x) => String(x ?? '').trim())
    .filter(Boolean);
  if (keyMoments.length) parts.push(`关键节点：\n${keyMoments.map((x) => `- ${x}`).join('\n')}`);
  const facts = (memory.facts ?? []).filter((f) => f && String(f.content ?? '').trim());
  if (facts.length) parts.push(`已确认的事实：\n${facts.map((f) => `- ${f.key ? `${f.key}：` : ''}${String(f.content).trim()}`).join('\n')}`);
  const states = (memory.states ?? []).filter((x) => String(x?.content ?? '').trim());
  if (states.length) parts.push(`角色状态：\n${states.map((x) => `- ${x.name ? `${x.name}：` : ''}${String(x.content).trim()}`).join('\n')}`);
  return parts.length ? block('长期记忆', parts.join('\n\n')) : '';
}

export function renderRetrievalBlock(snippets = []) {
  const lines = snippets
    .map((s) => (typeof s === 'string' ? s : s?.body ?? ''))
    .filter((x) => String(x ?? '').trim())
    .map((x) => `- ${String(x).trim()}`);
  return lines.length ? block('相关回忆', lines.join('\n')) : '';
}

function normalizeHistory(history = [], { showSpeaker = false } = {}) {
  const out = [];
  for (const m of history) {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
    const rawContent = String(m?.content ?? m?.body ?? '').trim();
    if (!role || !rawContent) continue;
    const speaker = showSpeaker && role === 'assistant' && m?.speakerName ? `[${m.speakerName}] ` : '';
    const content = `${speaker}${rawContent}`;
    out.push({
      role,
      content,
      ...(Array.isArray(m?.attachments) && m.attachments.length ? { attachments: m.attachments } : {}),
    });
  }
  return out;
}

function seg(text, key) {
  return { key, text: text ?? '', tokens: text ? estimateTokens(text) : 0, chars: text ? [...text].length : 0 };
}

/** 只替换正文类字段：不碰 regex_scripts / widget 模板这类「本身可能含 {{}}」的元数据。 */
function transformCard(card, tf) {
  if (!card) return card;
  let out;
  try { out = JSON.parse(JSON.stringify(card)); } catch { return card; }
  const d = out.data ?? out;
  for (const key of [
    'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
    'system_prompt', 'post_history_instructions', 'creator_notes',
  ]) {
    if (typeof d[key] === 'string') d[key] = tf(d[key]);
  }
  for (const key of ['alternate_greetings', 'group_only_greetings']) {
    if (Array.isArray(d[key])) d[key] = d[key].map((x) => (typeof x === 'string' ? tf(x) : x));
  }
  const sections = d?.extensions?.caveduck?.sections;
  if (sections && typeof sections === 'object') {
    for (const section of Object.values(sections)) {
      if (section && typeof section === 'object' && typeof section.text === 'string') {
        section.text = tf(section.text);
      } else if (typeof section === 'string') {
        // 有些卡把 sections 存成 { name: "正文" }
      }
    }
    for (const [key, section] of Object.entries(sections)) {
      if (typeof section === 'string') sections[key] = tf(section);
    }
  }
  return out;
}

function transformHits(hits, tf) {
  return (Array.isArray(hits) ? hits : []).map((h) => {
    if (typeof h === 'string') return tf(h);
    if (h && typeof h.content === 'string') return { ...h, content: tf(h.content) };
    return h;
  });
}

function transformPersona(persona, tf) {
  if (!persona) return persona;
  const p = persona.persona;
  const inner = p && typeof p === 'object' && !Array.isArray(p)
    ? Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'string' ? tf(v) : v]))
    : (typeof p === 'string' ? tf(p) : p);
  return { ...persona, name: tf(persona.name ?? ''), persona: inner };
}

function transformMemory(memory, tf) {
  if (!memory) return memory;
  return {
    ...memory,
    summary: tf(memory.summary ?? ''),
    locked: (Array.isArray(memory.locked) ? memory.locked : []).map((x) => tf(x)),
    keyMoments: (Array.isArray(memory.keyMoments) ? memory.keyMoments : []).map((m) => (
      typeof m === 'string' ? tf(m) : { ...m, content: tf(m?.content ?? '') }
    )),
    facts: (Array.isArray(memory.facts) ? memory.facts : []).map((f) => ({ ...f, content: tf(f.content ?? '') })),
    states: (Array.isArray(memory.states) ? memory.states : []).map((s) => ({ ...s, content: tf(s.content ?? '') })),
  };
}

/**
 * 组装一次请求。
 * @param {object} ctx
 *   card / world / lorebookHits / persona / memory / retrieval / history / stateProtocol / input
 * @param {object} opts
 *   budget、systemBase、writingRules、postHistoryPlacement('system'|'inline')、withText
 * @returns {{ system:string, postHistory:string, history:object[], input:string, messages:object[], report:object }}
 */
export function buildPrompt(ctx = {}, opts = {}) {
  const budget = Number(opts.budget ?? ctx.budget ?? DEFAULT_BUDGET);
  const placement = opts.postHistoryPlacement ?? 'system';
  const promptCacheMode = opts.promptCacheMode === 'auto' ? 'auto' : 'off';
  const cacheFriendly = promptCacheMode === 'auto';
  const lorebookPosition = (cacheFriendly || opts.lorebookPosition === 'after_history')
    ? 'after_history'
    : 'before_char';
  // 宏 + 正则：都在送模型之前生效，前面板（display）另走一路
  const regexRules = Array.isArray(opts.regexRules) ? opts.regexRules : [];
  const macroCtx = opts.macros ?? null;
  const runMaskedMacros = (rawText, pattern) => {
    const saved = [];
    const masked = String(rawText ?? '').replace(pattern, (m) => {
      const idx = saved.push(m) - 1;
      return `\u0000M_${idx}\u0000`;
    });
    const replaced = applyMacros(masked, macroCtx);
    return replaced.replace(/\u0000M_(\d+)\u0000/g, (_, idx) => saved[Number(idx)] ?? '');
  };
  const VOLATILE_RE = /\{\{\s*(?:time|isotime|random(?:::[^}]*)?|pick(?:::[^}]*)?|roll(?:::[^}]*)?)\s*\}\}/gi;
  const UNTRUSTED_RE = /\{\{\s*(?:#if\b[^}]*|\/if\b|else\b|(?:getvar|globalvar|random|pick)\s*::[^}]*|(?:description|personality|scenario|persona|system_prompt|lastmessage))\s*\}\}/gi;
  const tf = (text, scope = 'all', { preserveVolatile = false, publicOnly = false } = {}) => {
    let out;
    if (!macroCtx) {
      out = String(text ?? '');
    } else if (publicOnly) {
      out = runMaskedMacros(text, UNTRUSTED_RE);
    } else if (preserveVolatile) {
      out = runMaskedMacros(text, VOLATILE_RE);
    } else {
      out = applyMacros(text, macroCtx);
    }
    if (regexRules.length) out = applyRegexRules(out, regexRules, 'prompt', scope);
    return out;
  };
  const transform = !!(macroCtx || regexRules.length);
  const tfStatic = (t, scope) => tf(t, scope, { preserveVolatile: cacheFriendly });
  const card = transform ? transformCard(ctx.card, (t) => tfStatic(t, 'char')) : ctx.card;
  const world = transform && ctx.world
    ? { ...ctx.world, name: tfStatic(ctx.world.name ?? '', 'lorebook'), description: tfStatic(ctx.world.description ?? '', 'lorebook') }
    : ctx.world;
  const lorebookHits = transform ? transformHits(ctx.lorebookHits, (t) => tf(t, 'lorebook')) : ctx.lorebookHits;
  const persona = transform ? transformPersona(ctx.persona, (t) => tfStatic(t, 'user')) : ctx.persona;
  const memory = transform ? transformMemory(ctx.memory, (t) => tfStatic(t, 'all')) : ctx.memory;
  const retrieval = transform
    ? (Array.isArray(ctx.retrieval) ? ctx.retrieval : []).map((s) => (
      typeof s === 'string'
        ? (cacheFriendly ? tf(s, 'all') : tfStatic(s, 'all'))
        : { ...s, body: cacheFriendly ? tf(s.body ?? '', 'all') : tfStatic(s.body ?? '', 'all') }
    ))
    : ctx.retrieval;

  const input = String(ctx.input ?? '').trim();
  const finalInput = transform ? tf(input, 'user', { publicOnly: true }) : input;
  // continuation（续写）时输入是空的：最后一条历史就是模型自己的半截回复，当作 prefill 用
  if (!input && !ctx.allowEmptyInput) throw new Error('buildPrompt: 当前输入是空的');

  const allLoreHits = Array.isArray(lorebookHits) ? lorebookHits : [];
  const afterHistoryHits = allLoreHits.filter((h) => h && typeof h === 'object' && h.position === 'after_history');
  const beforeCharHits = (lorebookPosition === 'after_history')
    ? []
    : allLoreHits.filter((h) => !(h && typeof h === 'object' && h.position === 'after_history'));
  const tailLore = lorebookPosition === 'after_history' || afterHistoryHits.length > 0;
  const tailLoreHits = lorebookPosition === 'after_history' ? allLoreHits : afterHistoryHits;
  const tailRetrieval = cacheFriendly;
  const directorRaw = ctx.directorPlan ? renderDirectorBlock(ctx.directorPlan) : String(ctx.directorText ?? '').trim();
  const directorText = transform && directorRaw ? tf(directorRaw, 'all') : directorRaw;
  const hasDirector = !!directorText;
  let order = cacheFriendly
    ? ['system_base', 'writing_rules', 'world', 'character', 'persona', 'memory', 'history', 'lorebook', 'retrieval', 'post_history', 'input']
    : (tailLore
      ? ['system_base', 'writing_rules', 'world', 'character', 'persona', 'memory', 'retrieval', 'history', 'lorebook', 'post_history', 'input']
      : SEGMENT_ORDER);
  if (hasDirector) {
    const idx = order.indexOf('post_history');
    order = [...order.slice(0, idx), 'director', ...order.slice(idx)];
  }

  const segments = new Map();
  const resolvedSystemBase = opts.systemBase ?? ctx.systemBase ?? SYSTEM_BASE;
  const resolvedWritingRules = opts.writingRules ?? ctx.writingRules ?? DEFAULT_RULES;
  segments.set('system_base', { ...seg(transform ? tfStatic(resolvedSystemBase, 'all') : resolvedSystemBase, 'system_base'), required: true });
  segments.set('writing_rules', seg(transform ? tfStatic(resolvedWritingRules, 'all') : resolvedWritingRules, 'writing_rules'));
  segments.set('world', seg(renderWorldBlock(world, lorebookPosition === 'after_history' ? [] : beforeCharHits), 'world'));
  const groupRoster = ctx.group ? renderGroupRosterBlock(ctx.group) : '';
  const charBlock = [card ? renderCardBlock(card) : '', groupRoster ? (transform ? tfStatic(groupRoster, 'all') : groupRoster) : '']
    .filter(Boolean).join('\n\n');
  segments.set('character', seg(charBlock, 'character'));
  segments.set('persona', seg(renderPersonaBlock(persona), 'persona'));
  segments.set('memory', seg(renderMemoryBlock(memory), 'memory'));
  segments.set('retrieval', seg(renderRetrievalBlock(retrieval), 'retrieval'));
  segments.set('director', seg(directorText, 'director'));
  if (tailLore) segments.set('lorebook', seg(renderLorebookBlock(tailLoreHits), 'lorebook'));
  const stateProtocolRaw = ctx.stateProtocol ?? opts.stateProtocol ?? '';
  const postHistoryInstructions = String(card?.data?.post_history_instructions ?? card?.post_history_instructions ?? '').trim();
  const presetPostHistory = String(opts.postHistoryAppend ?? ctx.postHistoryAppend ?? '').trim();
  const postHistoryText = [
    transform ? tf(stateProtocolRaw) : stateProtocolRaw,
    postHistoryInstructions,
    presetPostHistory ? (transform ? tf(presetPostHistory, 'all') : presetPostHistory) : '',
  ].filter(Boolean).join('\n\n');
  segments.set('post_history', { ...seg(postHistoryText, 'post_history'), required: true });
  segments.set('input', { ...seg(finalInput, 'input'), required: true });

  const historyAll = normalizeHistory(ctx.history, { showSpeaker: !!ctx.group }).map((m) => (
    transform ? { ...m, content: tf(m.content, m.role === 'user' ? 'user' : 'char', { publicOnly: true }) } : m
  ));
  const historySeg = {
    key: 'history',
    messages: historyAll,
    tokens: historyAll.reduce((n, m) => n + estimateMessage(m), 0),
    chars: historyAll.reduce((n, m) => n + m.content.length, 0),
    required: false,
  };
  segments.set('history', historySeg);

  // ---- 预算分配 -----------------------------------------------------------
  const kept = new Set();
  const reasons = new Map();
  let used = 0;

  for (const key of ['input', 'post_history', 'system_base']) {
    const s = segments.get(key);
    if (!s.text && !s.required) continue;
    if (s.tokens + used > budget) {
      throw new Error(`预算不够：${key} 单独就要 ${s.tokens} token，预算是 ${budget}`);
    }
    kept.add(key);
    used += s.tokens;
  }

  // 先落核心人设与长期记忆（character / persona / memory），再预留最近 2 条对话保底，
  // 随后放 retrieval / lorebook / world / director，再由新到旧回填其余 history，最后是 writing_rules。
  const tryKeepStatic = (key) => {
    const s = segments.get(key);
    if (!s || !s.text) { reasons.set(key, 'empty'); return; }
    if (used + s.tokens <= budget) {
      kept.add(key);
      used += s.tokens;
      reasons.set(key, 'kept');
    } else {
      reasons.set(key, 'budget');
    }
  };

  for (const key of ['character', 'persona', 'memory']) tryKeepStatic(key);

  const floorPicked = [];
  let floorStartIdx = historySeg.messages.length;
  if (historySeg.messages.length) {
    const minFloor = Math.max(0, historySeg.messages.length - 2);
    for (let i = historySeg.messages.length - 1; i >= minFloor; i--) {
      const cost = estimateMessage(historySeg.messages[i]);
      if (used + cost > budget) break;
      floorPicked.unshift(historySeg.messages[i]);
      used += cost;
      floorStartIdx = i;
    }
  }

  const midKeys = ['retrieval', 'world'];
  if (tailLore) midKeys.push('lorebook');
  if (hasDirector) midKeys.push('director');
  midKeys.sort((a, b) => (PRIORITY[b] ?? 62) - (PRIORITY[a] ?? 62));
  for (const key of midKeys) tryKeepStatic(key);

  if (!historySeg.messages.length) {
    reasons.set('history', 'empty');
  } else {
    const picked = [...floorPicked];
    let firstIdx = floorStartIdx;
    for (let i = floorStartIdx - 1; i >= 0; i--) {
      const cost = estimateMessage(historySeg.messages[i]);
      if (used + cost > budget) break;
      picked.unshift(historySeg.messages[i]);
      used += cost;
      firstIdx = i;
    }
    // 开启提示词缓存且历史被裁剪时，丢弃点按 4 条对齐，避免每新增 1 轮导致 history 前缀整体失效
    const HISTORY_CHUNK = 4;
    if (cacheFriendly && firstIdx > 0 && picked.length > floorPicked.length + HISTORY_CHUNK) {
      const alignedFirst = Math.min(floorStartIdx, Math.ceil(firstIdx / HISTORY_CHUNK) * HISTORY_CHUNK);
      const extraDrop = alignedFirst - firstIdx;
      if (extraDrop > 0 && picked.length - extraDrop >= Math.max(2, floorPicked.length)) {
        const droppedMsgs = picked.splice(0, extraDrop);
        for (const dm of droppedMsgs) used -= estimateMessage(dm);
        firstIdx = alignedFirst;
      }
    }
    historySeg.picked = picked;
    if (picked.length) {
      kept.add('history');
      reasons.set('history', picked.length === historySeg.messages.length ? 'all' : `trimmed:${historySeg.messages.length - picked.length}`);
    } else {
      reasons.set('history', 'budget');
    }
  }

  tryKeepStatic('writing_rules');

  // ---- 按固定顺序拼装 -----------------------------------------------------
  const systemParts = [];
  const reportSegs = [];
  const isTailKey = (k) => k === 'history' || k === 'post_history' || k === 'input' || k === 'lorebook'
    || (tailRetrieval && k === 'retrieval') || (cacheFriendly && k === 'director');
  for (const key of order) {
    const s = segments.get(key);
    if (key === 'director' && !s.text) continue;
    const cacheZone = (key === 'lorebook' || key === 'director' || (tailRetrieval && key === 'retrieval') || key === 'post_history' || key === 'input')
      ? 'dynamic'
      : 'static';
    if (isTailKey(key)) {
      reportSegs.push({
        key,
        cacheZone,
        chars: key === 'history' ? (s.picked ?? []).reduce((n, m) => n + m.content.length, 0) : s.chars,
        tokens: key === 'history'
          ? (s.picked ?? []).reduce((n, m) => n + estimateMessage(m), 0)
          : s.tokens,
        kept: kept.has(key),
        reason: (key === 'history' || key === 'lorebook' || key === 'retrieval' || key === 'director') ? (reasons.get(key) ?? 'empty') : 'required',
        ...(opts.withText ? { text: key === 'history' ? '' : s.text } : {}),
      });
      continue;
    }
    if (kept.has(key) && s.text) systemParts.push(s.text);
    reportSegs.push({
      key,
      cacheZone,
      chars: s.chars,
      tokens: s.tokens,
      kept: kept.has(key),
      reason: s.required ? 'required' : (reasons.get(key) ?? 'empty'),
      ...(opts.withText ? { text: s.text } : {}),
    });
  }

  const system = systemParts.join('\n\n');
  const lorebookTail = tailLore && kept.has('lorebook') ? segments.get('lorebook').text : '';
  const retrievalTail = tailRetrieval && kept.has('retrieval') ? segments.get('retrieval').text : '';
  const directorTail = cacheFriendly && kept.has('director') ? segments.get('director').text : '';
  const postHistory = kept.has('post_history') ? segments.get('post_history').text : '';
  const history = kept.has('history') ? historySeg.picked : [];

  const inputAttachments = Array.isArray(ctx.inputAttachments) && ctx.inputAttachments.length ? ctx.inputAttachments : null;
  const finalUserMsg = (content) => ({
    role: 'user',
    content,
    ...(inputAttachments ? { attachments: inputAttachments } : {}),
  });

  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  const isPrefill = ctx.isPrefill !== undefined
    ? (Boolean(ctx.isPrefill) && history.at(-1)?.role === 'assistant')
    : (!finalInput && !inputAttachments && history.at(-1)?.role === 'assistant');
  if (isPrefill) {
    messages.push(...history.slice(0, -1));
    if (lorebookTail) messages.push({ role: 'system', content: lorebookTail });
    if (retrievalTail) messages.push({ role: 'system', content: retrievalTail });
    if (directorTail) messages.push({ role: 'system', content: directorTail });
    if (postHistory) messages.push({ role: 'system', content: postHistory });
    messages.push(history.at(-1));
  } else {
    messages.push(...history);
    if (lorebookTail) messages.push({ role: 'system', content: lorebookTail });
    if (retrievalTail) messages.push({ role: 'system', content: retrievalTail });
    if (directorTail) messages.push({ role: 'system', content: directorTail });
    if (postHistory) {
      if (placement === 'inline' && finalInput) {
        messages.push(finalUserMsg(`${postHistory}\n\n${finalInput}`));
      } else {
        messages.push({ role: 'system', content: postHistory });
        if (finalInput || inputAttachments) messages.push(finalUserMsg(finalInput || '（附带图片）'));
      }
    } else if (finalInput || inputAttachments || ctx.allowEmptyInput) {
      messages.push(finalUserMsg(finalInput || (inputAttachments ? '（附带图片）' : '[继续对话]')));
    }
  }

  const totalTokens = messages.reduce((n, m) => n + estimateMessage(m), 0);
  const staticTokens = (system ? estimateMessage({ role: 'system', content: system }) : 0)
    + history.reduce((n, m) => n + estimateMessage(m), 0);
  const dynamicTokens = Math.max(0, totalTokens - staticTokens);

  return {
    system,
    lorebookTail,
    retrievalTail,
    postHistory,
    history,
    input: finalInput,
    messages,
    report: {
      budget,
      used: totalTokens,
      remaining: budget - totalTokens,
      placement,
      lorebookPosition,
      promptCacheMode,
      cache: {
        mode: promptCacheMode,
        staticTokens,
        dynamicTokens,
        ratio: totalTokens > 0 ? Number((staticTokens / totalTokens).toFixed(3)) : 0,
      },
      segments: reportSegs,
      dropped: reportSegs.filter((s) => !s.kept && s.reason === 'budget').map((s) => s.key),
      historyKept: history.length,
      historyTotal: historyAll.length,
      estimatedTokens: totalTokens,
      separatorTokens: Math.max(0, totalTokens - (estimateTokens(system) + history.reduce((n, m) => n + estimateMessage(m), 0) + (lorebookTail ? estimateMessage({ role: 'system', content: lorebookTail }) : 0) + (retrievalTail ? estimateMessage({ role: 'system', content: retrievalTail }) : 0) + estimateTokens(postHistory) + (finalInput ? estimateMessage({ role: 'user', content: finalInput }) : 0))),
      overheadPerMessage: MESSAGE_OVERHEAD,
    },
  };
}

/** 组装后的 messages 直接给 OpenAI 兼容接口用。 */
export function toOpenAIMessages(prompt) {
  return prompt.messages;
}

/** 给检查器 / 调试用：把 prompt 拍平成一段可读文本。 */
export function explainPrompt(prompt) {
  const lines = [`预算 ${prompt.report.budget} · 估算 ${prompt.report.used} · 剩余 ${prompt.report.remaining}`];
  for (const s of prompt.report.segments) {
    lines.push(`${s.kept ? '✔' : '✘'} ${s.key.padEnd(14)} ${String(s.tokens).padStart(6)} tok ${String(s.chars).padStart(6)} 字  ${s.reason}`);
  }
  return lines.join('\n');
}
