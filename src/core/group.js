// 群聊纯逻辑：4 种发言挑选模式（natural / all / manual / smart）+ 群成员上下文拼装。
import { extractJsonObject } from './json.js';
import { cardName } from './card.js';

export const GROUP_REPLY_MODES = ['natural', 'all', 'manual', 'smart'];

/** 解析用户话里的 `@角色名` 或直接点名（返回最先被点到的未静音成员）。 */
export function findMentionedMembers(input = '', members = []) {
  const raw = String(input ?? '');
  if (!raw.trim() || !Array.isArray(members)) return [];
  const active = members.filter((m) => !m.muted);
  const hits = [];
  for (const m of active) {
    const names = [m.name, m.nickname].filter((n) => typeof n === 'string' && n.trim());
    let earliest = Infinity;
    for (const name of names) {
      const idxAt = raw.indexOf(`@${name}`);
      const idxPlain = raw.indexOf(name);
      const pos = idxAt >= 0 ? idxAt : idxPlain;
      if (pos >= 0 && pos < earliest) earliest = pos;
    }
    if (Number.isFinite(earliest)) hits.push({ pos: earliest, member: m });
  }
  return hits.sort((a, b) => a.pos - b.pos).map((h) => h.member);
}

/** 构造 smart 模式「上下文选人」提示词。 */
export function buildGroupSelectMessages({
  members = [],
  history = [],
  input = '',
  customPrompt = '',
} = {}) {
  const active = members.filter((m) => !m.muted);
  const recent = (Array.isArray(history) ? history : [])
    .slice(-6)
    .map((m) => `${m.speakerName || (m.role === 'user' ? '用户' : '角色')}：${String(m.body ?? m.content ?? '').slice(0, 150)}`)
    .join('\n');

  const roster = active.map((m) => `- ${m.characterId}: ${m.name}${m.roleNote ? `（${m.roleNote}）` : ''} [活跃度 ${m.talkativeness}]`).join('\n');
  const sys = [
    customPrompt ? String(customPrompt).trim() : '根据当前对话语境，从候选中选出最合适下一位发言的 1 名或多名角色。',
    '只输出严格 JSON：{ "speakerIds": ["characterId"], "reason": "简短理由" }',
  ].join('\n\n');

  const user = [
    `候选角色：\n${roster}`,
    recent ? `近期对话：\n${recent}` : '',
    input ? `当前消息：\n${input}` : '',
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/** 解析选人模型返回值，确保只返回处于活跃名单里的 ID。 */
export function parseGroupSelection(text = '', members = []) {
  const activeIds = new Set(members.filter((m) => !m.muted).map((m) => m.characterId));
  const obj = extractJsonObject(text);
  const rawIds = Array.isArray(obj?.speakerIds)
    ? obj.speakerIds
    : (obj?.speakerId ? [obj.speakerId] : []);
  const picked = rawIds.map(String).filter((id) => activeIds.has(id));
  if (picked.length) return { speakerIds: picked, reason: String(obj?.reason ?? '').trim() };

  // 退而求其次看文本里提到了哪个角色名
  const mentioned = findMentionedMembers(text, members);
  if (mentioned.length) return { speakerIds: [mentioned[0].characterId], reason: 'matched-name' };
  return { speakerIds: [], reason: 'empty' };
}

/**
 * 根据模式决定本轮依次发言的成员列表（保证永不返回静音成员）。
 * @returns {Array<object>}
 */
export function selectGroupSpeakers({
  mode = 'natural',
  members = [],
  input = '',
  history = [],
  preferredSpeakerId = null,
  smartPickedIds = null,
  rng = Math.random,
} = {}) {
  const active = (Array.isArray(members) ? members : [])
    .filter((m) => !m.muted)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  if (!active.length) return [];

  if (preferredSpeakerId) {
    const exact = active.find((m) => m.characterId === preferredSpeakerId);
    if (exact) return [exact];
  }

  if (mode === 'all') {
    return active;
  }

  if (mode === 'manual') {
    const mentioned = findMentionedMembers(input, active);
    return mentioned.length ? [mentioned[0]] : [active[0]];
  }

  if (mode === 'smart' && Array.isArray(smartPickedIds) && smartPickedIds.length) {
    const picked = smartPickedIds
      .map((id) => active.find((m) => m.characterId === id))
      .filter(Boolean);
    if (picked.length) return picked;
  }

  // natural（或 smart 兜底）：先看显式提及，否则避开刚刚说过话的那位，按活跃度加权抽
  const mentioned = findMentionedMembers(input, active);
  if (mentioned.length) return mentioned.slice(0, Math.min(2, active.length));

  const lastAssistant = [...(Array.isArray(history) ? history : [])].reverse()
    .find((m) => m.role === 'assistant');
  const pool = active.length > 1 && lastAssistant?.characterId
    ? active.filter((m) => m.characterId !== lastAssistant.characterId)
    : active;
  const weights = pool.map((m) => Math.max(0.05, Number(m.talkativeness ?? 0.5)));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r <= 0) return [pool[i]];
  }
  return [pool[0]];
}

/** 生成同场其他角色的简要档案，让当前说话角色不跑偏也知道谁在场。 */
export function renderGroupRosterBlock({ speaker, members = [], memberCards = new Map() } = {}) {
  if (!Array.isArray(members) || members.length <= 1) return '';
  const lines = ['【当前群聊成员（仅你须扮演主视角色，绝不代演其他角色台词或替用户发言）】'];
  for (const m of members) {
    const c = memberCards.get(m.characterId);
    const name = m.name || cardName(c?.card, '角色');
    const summary = String(c?.card?.data?.personality ?? c?.card?.data?.description ?? '').replace(/\s+/g, ' ').slice(0, 120);
    const flags = [];
    if (speaker && m.characterId === speaker.characterId) flags.push('当前发言者');
    if (m.muted) flags.push('已静音/暂离场');
    if (m.roleNote) flags.push(m.roleNote);
    lines.push(`- ${name}${flags.length ? ` [${flags.join(' · ')}]` : ''}${summary ? `：${summary}` : ''}`);
  }
  if (speaker?.name) {
    lines.push(`本轮由【${speaker.name}】单独发言。不要替群里其他人物写台词或内心独白。`);
  }
  return lines.join('\n');
}
