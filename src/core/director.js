// 导演层纯逻辑：先规划节奏/场景节拍再动笔（pacing: hold / balanced / push）。
import { extractJsonObject } from './json.js';

export const DIRECTOR_PACINGS = ['hold', 'balanced', 'push'];

const PACING_GUIDE = {
  hold: 'hold（慢热铺垫/定格张力）：不要急于推进重大转折或提前解决冲突，多写当下的试探、动作与微表情。',
  balanced: 'balanced（自然推进）：顺着当前情绪和互动节奏写一个清晰节拍，留出对话接缝。',
  push: 'push（强力推进/揭晓变化）：推动事件向前走一步，允许出现新线索、主动抉择或明确进展。',
};

/** 构造导演规划提示词（供辅助/主模型非流式返回 JSON）。 */
export function buildDirectorMessages({
  characterName = '',
  scenario = '',
  summary = '',
  history = [],
  input = '',
  pacing = 'balanced',
  manualNote = '',
  groupMembers = [],
} = {}) {
  const mode = DIRECTOR_PACINGS.includes(pacing) ? pacing : 'balanced';
  const recent = (Array.isArray(history) ? history : [])
    .slice(-6)
    .map((m) => `${m.speakerName || (m.role === 'user' ? '用户' : characterName || '角色')}：${String(m.body ?? m.content ?? '').slice(0, 180)}`)
    .join('\n');

  const sys = [
    '【任务：叙事导演分场规划】',
    '你只做本轮叙事前的轻量分场规划，不要写正文对白，只输出一个严格 JSON 对象：',
    '{',
    `  "pacing": "${mode}",`,
    '  "beat": "本轮最核心的动作/对话节拍（25-50字）",',
    '  "conflict": "当下的人物张力或顾虑",',
    '  "avoid": "本轮避免抢演或过早跳过的事项",',
    '  "tone": "感官基调与情绪氛围",',
    '  "nextHook": "收尾给用户留出的接缝"',
    '}',
    `节奏指令：${PACING_GUIDE[mode]}`,
  ].join('\n');

  const lines = [];
  if (groupMembers?.length) lines.push(`同场角色：${groupMembers.map((m) => m.name).join('、')}`);
  else if (characterName) lines.push(`角色：${characterName}`);
  if (scenario) lines.push(`场景：${String(scenario).slice(0, 240)}`);
  if (summary) lines.push(`前情摘要：${String(summary).slice(0, 240)}`);
  if (recent) lines.push(`近期对话：\n${recent}`);
  if (manualNote) lines.push(`用户导演批注：${manualNote}`);
  lines.push(`本轮用户输入：${String(input ?? '').slice(0, 300)}`);

  return [
    { role: 'system', content: sys },
    { role: 'user', content: lines.join('\n\n') },
  ];
}

/** 解析导演输出；模型失败或格式乱时安全退回启发式节拍。 */
export function parseDirectorPlan(text = '', { pacing = 'balanced', manualNote = '', input = '' } = {}) {
  const obj = extractJsonObject(text);
  const mode = DIRECTOR_PACINGS.includes(obj?.pacing) ? obj.pacing
    : (DIRECTOR_PACINGS.includes(pacing) ? pacing : 'balanced');
  if (obj && (obj.beat || obj.tone || obj.avoid)) {
    return {
      source: 'llm',
      pacing: mode,
      beat: String(obj.beat ?? '').trim(),
      conflict: String(obj.conflict ?? '').trim(),
      avoid: String(obj.avoid ?? '').trim(),
      tone: String(obj.tone ?? '').trim(),
      nextHook: String(obj.nextHook ?? '').trim(),
      manualNote: String(manualNote ?? '').trim(),
    };
  }
  return heuristicDirectorPlan({ pacing: mode, manualNote, input });
}

export function heuristicDirectorPlan({ pacing = 'balanced', manualNote = '', input = '' } = {}) {
  const mode = DIRECTOR_PACINGS.includes(pacing) ? pacing : 'balanced';
  const defaultBeat = mode === 'hold'
    ? '聚焦眼前动作与微妙情绪反应，暂缓揭晓底牌或剧情大步跃迁。'
    : mode === 'push'
      ? '推动当前冲突向前迈出明确一步，给出新信息或关键行动。'
      : '承接用户刚才的话写出自然回应，推进一个小动作并留出回应余地。';
  return {
    source: 'heuristic',
    pacing: mode,
    beat: manualNote ? String(manualNote).trim() : defaultBeat,
    conflict: input ? `回应「${String(input).replace(/\s+/g, ' ').slice(0, 36)}」带来的局部变化` : '维持当前张力',
    avoid: mode === 'hold' ? '不要替用户做决定，也不要急着总结或完结场景' : '不要替用户说话或做决定',
    tone: mode === 'hold' ? '克制、注重感官与微表情细节' : mode === 'push' ? '紧凑、行动导向' : '自然在场',
    nextHook: '停在对方可接话的瞬间',
    manualNote: String(manualNote ?? '').trim(),
  };
}

/** 把导演分场规划格式化成可注入提示词管线的段落。 */
export function renderDirectorBlock(plan) {
  if (!plan) return '';
  const parts = [`【导演分场（pacing: ${plan.pacing}）】`];
  if (plan.beat) parts.push(`- 本轮节拍：${plan.beat}`);
  if (plan.conflict) parts.push(`- 关注张力：${plan.conflict}`);
  if (plan.tone) parts.push(`- 氛围基调：${plan.tone}`);
  if (plan.avoid) parts.push(`- 规避事项：${plan.avoid}`);
  if (plan.nextHook) parts.push(`- 收尾留白：${plan.nextHook}`);
  if (plan.manualNote) parts.push(`- 补充指导：${plan.manualNote}`);
  return parts.join('\n');
}
