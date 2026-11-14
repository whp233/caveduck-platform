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
  history: 80,
  persona: 70,
  memory: 65,
  world: 60,
  retrieval: 55,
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

function normalizeHistory(history = []) {
  const out = [];
  for (const m of history) {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
    const content = String(m?.content ?? m?.body ?? '').trim();
    if (!role || !content) continue;
    out.push({ role, content });
  }
  return out;
}

function seg(text, key) {
  return { key, text: text ?? '', tokens: text ? estimateTokens(text) : 0, chars: text ? [...text].length : 0 };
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
  const input = String(ctx.input ?? '').trim();
  // continuation（续写）时输入是空的：最后一条历史就是模型自己的半截回复，当作 prefill 用
  if (!input && !ctx.allowEmptyInput) throw new Error('buildPrompt: 当前输入是空的');

  const segments = new Map();
  segments.set('system_base', { ...seg(opts.systemBase ?? ctx.systemBase ?? SYSTEM_BASE, 'system_base'), required: true });
  segments.set('writing_rules', seg(ctx.writingRules ?? DEFAULT_RULES, 'writing_rules'));
  segments.set('world', seg(renderWorldBlock(ctx.world, ctx.lorebookHits), 'world'));
  segments.set('character', seg(ctx.card ? renderCardBlock(ctx.card) : '', 'character'));
  segments.set('persona', seg(renderPersonaBlock(ctx.persona), 'persona'));
  segments.set('memory', seg(renderMemoryBlock(ctx.memory), 'memory'));
  segments.set('retrieval', seg(renderRetrievalBlock(ctx.retrieval), 'retrieval'));
  segments.set('post_history', { ...seg(ctx.stateProtocol ?? opts.stateProtocol ?? '', 'post_history'), required: true });
  segments.set('input', { ...seg(input, 'input'), required: true });

  const historyAll = normalizeHistory(ctx.history);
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

  const optional = ['character', 'history', 'persona', 'memory', 'world', 'retrieval', 'writing_rules']
    .sort((a, b) => PRIORITY[b] - PRIORITY[a]);

  for (const key of optional) {
    const s = segments.get(key);
    if (key === 'history') {
      if (!historySeg.messages.length) { reasons.set(key, 'empty'); continue; }
      const picked = [];
      // 从最新的往回拿，拿不下就停 —— 保留的是连续的近期上下文
      for (let i = historySeg.messages.length - 1; i >= 0; i--) {
        const cost = estimateMessage(historySeg.messages[i]);
        if (used + cost > budget) break;
        picked.unshift(historySeg.messages[i]);
        used += cost;
      }
      historySeg.picked = picked;
      if (picked.length) {
        kept.add(key);
        reasons.set(key, picked.length === historySeg.messages.length ? 'all' : `trimmed:${historySeg.messages.length - picked.length}`);
      } else {
        reasons.set(key, 'budget');
      }
      continue;
    }
    if (!s.text) { reasons.set(key, 'empty'); continue; }
    if (used + s.tokens <= budget) {
      kept.add(key);
      used += s.tokens;
      reasons.set(key, 'kept');
    } else {
      reasons.set(key, 'budget');
    }
  }

  // ---- 按固定顺序拼装 -----------------------------------------------------
  const systemParts = [];
  const reportSegs = [];
  for (const key of SEGMENT_ORDER) {
    const s = segments.get(key);
    if (key === 'history' || key === 'post_history' || key === 'input') {
      reportSegs.push({
        key,
        chars: key === 'history' ? (s.picked ?? []).reduce((n, m) => n + m.content.length, 0) : s.chars,
        tokens: key === 'history'
          ? (s.picked ?? []).reduce((n, m) => n + estimateMessage(m), 0)
          : s.tokens,
        kept: kept.has(key),
        reason: key === 'history' ? (reasons.get(key) ?? 'empty') : 'required',
        ...(opts.withText ? { text: key === 'history' ? '' : s.text } : {}),
      });
      continue;
    }
    if (kept.has(key) && s.text) systemParts.push(s.text);
    reportSegs.push({
      key,
      chars: s.chars,
      tokens: s.tokens,
      kept: kept.has(key),
      reason: s.required ? 'required' : (reasons.get(key) ?? 'empty'),
      ...(opts.withText ? { text: s.text } : {}),
    });
  }

  const system = systemParts.join('\n\n');
  const postHistory = kept.has('post_history') ? segments.get('post_history').text : '';
  const history = kept.has('history') ? historySeg.picked : [];

  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push(...history);
  if (postHistory) {
    if (placement === 'inline' && input) {
      messages.push({ role: 'user', content: `${postHistory}\n\n${input}` });
    } else {
      messages.push({ role: 'system', content: postHistory });
      if (input) messages.push({ role: 'user', content: input });
    }
  } else if (input) {
    messages.push({ role: 'user', content: input });
  }

  const totalTokens = messages.reduce((n, m) => n + estimateMessage(m), 0);

  return {
    system,
    postHistory,
    history,
    input,
    messages,
    report: {
      budget,
      used: totalTokens,
      remaining: budget - totalTokens,
      placement,
      segments: reportSegs,
      dropped: reportSegs.filter((s) => !s.kept && s.reason === 'budget').map((s) => s.key),
      historyKept: history.length,
      historyTotal: historyAll.length,
      estimatedTokens: totalTokens,
      separatorTokens: Math.max(0, totalTokens - (estimateTokens(system) + history.reduce((n, m) => n + estimateMessage(m), 0) + estimateTokens(postHistory) + estimateMessage({ role: 'user', content: input }))),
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
