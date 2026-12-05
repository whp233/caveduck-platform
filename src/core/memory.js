// 记忆压缩（纯逻辑）：决定压哪一段、写什么提示词、怎么清洗模型输出。
//
// 策略（docs/02-plan.md §5，misthill-local 已验证）：
//   保留最近 N 条原文不动 → 把更早的一段交给模型压成 200–400 字摘要 →
//   新摘要与旧摘要合并（提示词里让模型合并，而不是本地拼接字符串）。
//
// 与 store 的分工：这里不碰数据库、不碰网络；只吃「消息数组 + 旧摘要」，吐「该压哪几条 + 提示词」。
// 副作用（写 chat.summary / 推进 compacted_through_id）在 service/memory.js。
//
// 关键不变量：
//   1. 只压「尚未压缩过」的消息（id > compacted_through_id）。
//   2. 最近 keepRecent 条永远保留原文。
//   3. 单次最多压 maxBatch 条 —— 导入 2000 条历史时不会一发把上下文窗口撑爆。
//   4. locked_note / fact 根本不进入压缩流程（它们不在 transcript 里）。
export const MEMORY_DEFAULTS = {
  keepRecent: 8,       // 保留原文的最近条数
  threshold: 24,       // 未压缩条数达到该值才触发
  maxBatch: 40,        // 单次最多压多少条
  perMessageChars: 400, // transcript 里每条最多保留多少字（防止一条超长回复吃掉预算）
  summaryMaxChars: 600, // 摘要长度上限（提示词里要求 200–400 字，留余量）
  minSummaryChars: 40,  // 短于此视为压缩失败，不落库
  maxTokens: 2048,      // 压缩调用的输出上限（给推理模型留思考余量）
  temperature: 0.3,
};

/** 从设置里取压缩参数（设置项可覆盖默认值）。 */
export function resolveOptions(settings = {}) {
  const pick = (v, d, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return d;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };
  return {
    enabled: settings.memory !== false,
    keepRecent: pick(settings.memoryKeepRecent, MEMORY_DEFAULTS.keepRecent, 2, 40),
    threshold: pick(settings.memoryThreshold, MEMORY_DEFAULTS.threshold, 6, 500),
    maxBatch: pick(settings.memoryMaxBatch, MEMORY_DEFAULTS.maxBatch, 4, 200),
    perMessageChars: MEMORY_DEFAULTS.perMessageChars,
    summaryMaxChars: pick(settings.summaryMaxChars, MEMORY_DEFAULTS.summaryMaxChars, 200, 2000),
    minSummaryChars: MEMORY_DEFAULTS.minSummaryChars,
    maxTokens: MEMORY_DEFAULTS.maxTokens,
    temperature: MEMORY_DEFAULTS.temperature,
  };
}

/**
 * 是否需要压缩。uncompacted 是「尚未进摘要的消息条数」。
 * force 时只要还有可压的内容就压（手动按钮 / 测试用）。
 */
export function shouldCompact({ uncompacted = 0, keepRecent = MEMORY_DEFAULTS.keepRecent } = {}, opts = {}) {
  const threshold = opts.threshold ?? MEMORY_DEFAULTS.threshold;
  if (opts.force) return uncompacted > keepRecent;
  return uncompacted >= threshold;
}

/**
 * 选出这一次要压缩的消息。
 * @param {Array<{id:number, role:string, body:string}>} rows 按 id 升序的「未压缩」消息
 * @returns {{old:Array, keep:Array, cutId:number, keptFromId:number|null}|null}
 */
export function planCompaction(rows = [], opts = {}) {
  const keepRecent = opts.keepRecent ?? MEMORY_DEFAULTS.keepRecent;
  const maxBatch = opts.maxBatch ?? MEMORY_DEFAULTS.maxBatch;

  const usable = rows.filter((r) => String(r?.body ?? '').trim());
  // 只有正文才有压缩价值：纯状态块的消息（body 为空）不参与，但它们的 id 也不该被当作切点
  if (!usable.length) return null;

  const cut = Math.min(usable.length - keepRecent, maxBatch);
  if (cut <= 0) return null;

  const old = usable.slice(0, cut);
  const keep = usable.slice(cut);
  return {
    old,
    keep,
    cutId: old[old.length - 1].id,
    keptFromId: keep[0]?.id ?? null,
    keptCount: keep.length,
  };
}

/** 把一段消息压成「玩家 / 叙事」交替的纯文本；超长消息保留首尾避免丢失结局动作。 */
export function formatTranscript(rows = [], { perMessageChars = MEMORY_DEFAULTS.perMessageChars } = {}) {
  return rows.map((m) => {
    const who = m.role === 'user' ? '玩家' : m.role === 'system' ? '旁白' : '叙事';
    const clean = String(m.body ?? '').replace(/\s+/g, ' ').trim();
    const chars = [...clean];
    let text = clean;
    if (chars.length > perMessageChars) {
      if (perMessageChars <= 16) {
        text = chars.slice(0, perMessageChars).join('');
      } else {
        const innerBudget = perMessageChars - 3;
        const headLen = Math.max(1, Math.ceil(innerBudget * 0.65));
        const tailLen = Math.max(1, innerBudget - headLen);
        text = `${chars.slice(0, headLen).join('')} … ${chars.slice(-tailLen).join('')}`;
      }
    }
    return `${who}：${text}`;
  }).filter((line) => line.length > 3).join('\n');
}

/** 压缩调用用的 messages（非流式 complete）。 */
export function buildCompactMessages({
  summary = '', transcript = '', maxChars = MEMORY_DEFAULTS.summaryMaxChars,
} = {}) {
  const rules = [
    `把下面这段互动小说记录压缩成一段前情提要，供后续续写参考。`,
    '要求：',
    `- 简体中文，第三人称，200–${Math.min(400, maxChars)} 字。`,
    '- 保留：已发生的关键事件、人物关系与态度变化、未解开的悬念、时间推进（第几天、几点）。',
    '- 丢弃：环境描写、重复对话、气氛铺垫、修辞。',
    '- 只输出提要正文：不要标题、不要列表符号、不要「前情提要：」这类前缀、不要解释。',
  ];
  if (summary) {
    rules.push('', '已有的前情提要（必须合并进来，不要丢信息；有冲突时以新记录为准）：', String(summary).trim());
  }

  const user = [
    ...rules,
    '',
    '本次要压缩的记录：',
    transcript,
  ].join('\n');

  return [
    { role: 'system', content: '你是叙事档案管理员，负责把长篇互动记录浓缩成不丢关键信息的前情提要。' },
    { role: 'user', content: user },
  ];
}

/**
 * 清洗模型输出：去代码块、去前缀、压空白、按句号截断到上限。
 * 太短（< minSummaryChars）返回空串，让调用方知道「这次压缩失败，别覆盖旧摘要」。
 */
export function cleanSummary(text, {
  maxChars = MEMORY_DEFAULTS.summaryMaxChars,
  minChars = MEMORY_DEFAULTS.minSummaryChars,
} = {}) {
  let s = String(text ?? '').trim();
  if (!s) return '';

  // 整段包在 ``` 里
  const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/.exec(s);
  if (fenced) s = fenced[1].trim();

  // 去掉自我介绍式的前缀与标题
  s = s.replace(/^(前情提要|摘要|剧情摘要|summary)\s*[:：]\s*/i, '');
  s = s.replace(/^#+\s*/gm, '');
  s = s.replace(/^[-*·•]\s*/gm, '');        // 列表符号（模型偶尔不听话）
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^「|」$/g, '').trim();

  if ([...s].length < minChars) return '';

  const chars = [...s];
  if (chars.length <= maxChars) return s;

  // 优先在句末截断，找不到就硬截
  const slice = chars.slice(0, maxChars).join('');
  const lastStop = Math.max(
    slice.lastIndexOf('。'), slice.lastIndexOf('！'),
    slice.lastIndexOf('？'), slice.lastIndexOf('；'),
  );
  return (lastStop >= minChars ? slice.slice(0, lastStop + 1) : slice).trim();
}

/** 压缩结果的一句话描述（写进 event / 日志）。 */
export function describeCompaction(result) {
  if (!result) return '未触发';
  if (result.ok && result.skipped) return `跳过（${result.skipped}）`;
  if (!result.ok) return `失败（${result.reason}）`;
  return `已压缩 ${result.compressed} 条 → 摘要 ${result.summaryChars} 字`;
}
