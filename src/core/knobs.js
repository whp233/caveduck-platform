// 会话偏好三旋钮（对齐 Caveduck 实测抓包字段）：
//   - positiveBiasLevel     ('default' | 'medium' | 'high')       正反馈 / 关系推进倾向
//   - userImpersonationLevel ('limited' | 'moderate' | 'allowed') 防抢话 / 玩家动作代演控制
//   - contextRelayMode      ('off' | 'auto')                      上下文接力锚点
//
// 默认值下（default / moderate / off / false / false）对默认规则保持零改动，只在用户主动调整时追加对应指令。

export const POSITIVE_BIAS_LEVELS = /** @type {const} */ (['default', 'medium', 'high']);
export const USER_IMPERSONATION_LEVELS = /** @type {const} */ (['limited', 'moderate', 'allowed']);
export const CONTEXT_RELAY_MODES = /** @type {const} */ (['off', 'auto']);

export const DEFAULT_KNOBS = {
  positiveBiasLevel: 'default',
  userImpersonationLevel: 'moderate',
  contextRelayMode: 'off',
  storyBooster: false,
  multiImageReply: false,
};

export const KNOB_CATALOG = {
  positiveBiasLevel: {
    key: 'positiveBiasLevel',
    label: '正反馈倾向',
    options: [
      { value: 'default', label: '自然冲突（默认）', desc: '按角色设定真实反应，允许拒绝、戒备或冷淡。' },
      { value: 'medium', label: '柔和倾听', desc: '适度软化对抗，角色更容易产生好奇或共情。' },
      { value: 'high', label: '积极迎合', desc: '优先朝亲近、认可与配合用户的方向推进。' },
    ],
  },
  userImpersonationLevel: {
    key: 'userImpersonationLevel',
    label: '防抢话 / 代演控制',
    options: [
      { value: 'limited', label: '严禁代演', desc: '绝不替「你」说话、决定或描写心理与下一步动作。' },
      { value: 'moderate', label: '适度衔接（默认）', desc: '以角色视角为主，不替用户表态或改变用户意图。' },
      { value: 'allowed', label: '允许代写过渡', desc: '可在不违背角色关系的前提下代写自然反应与动作。' },
    ],
  },
  contextRelayMode: {
    key: 'contextRelayMode',
    label: '上下文接力',
    options: [
      { value: 'off', label: '关闭（默认）', desc: '按常规窗口与摘要拼装历史。' },
      { value: 'auto', label: '自动接力', desc: '结尾追加现场锚点（时间/位置/上一轮余韵），减少跳戏与丢失细节。' },
    ],
  },
  storyBooster: {
    key: 'storyBooster',
    label: '使用故事助推器',
    desc: '零延迟破局推进：当剧情停滞、反复客套或卡住时，主动推动事件或场景展开一格。',
  },
  multiImageReply: {
    key: 'multiImageReply',
    label: '包含多张图像的回复',
    desc: '回复时允许在多个段落穿插或附带多张符合当前情境的角色图/CG素材。',
  },
};

export function normalizePositiveBias(v, fallback = 'default') {
  if (v === undefined || v === null || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  if (s === 'off') return 'default';
  if (s === 'low') return 'medium';
  if (POSITIVE_BIAS_LEVELS.includes(s)) return s;
  return null;
}

export function normalizeUserImpersonation(v, fallback = 'moderate') {
  if (v === undefined || v === null || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  if (s === 'strict' || s === 'off') return 'limited';
  if (USER_IMPERSONATION_LEVELS.includes(s)) return s;
  return null;
}

export function normalizeContextRelay(v, fallback = 'off') {
  if (v === undefined || v === null || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  if (s === 'on' || s === 'true' || s === '1') return 'auto';
  if (s === 'false' || s === '0') return 'off';
  if (CONTEXT_RELAY_MODES.includes(s)) return s;
  return null;
}

export function normalizeKnobBool(v, fallback = false) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'on', 'yes', 'auto'].includes(s)) return true;
  if (['false', '0', 'off', 'no'].includes(s)) return false;
  return null;
}

/**
 * 从 snake_case / camelCase 混合输入里提取合法旋钮值。
 * onError(msg) 用于 settings.js 抛 SettingsError；未传则回退默认。
 */
export function normalizeKnobs(raw = {}, { onError = null } = {}) {
  const out = {};
  const pb = raw.positiveBiasLevel !== undefined ? raw.positiveBiasLevel : raw.positive_bias_level;
  if (pb !== undefined) {
    const val = normalizePositiveBias(pb, null);
    if (!val) {
      if (onError) onError(`positiveBiasLevel 不支持 ${pb}（可选：${POSITIVE_BIAS_LEVELS.join(' / ')}）`);
    } else out.positiveBiasLevel = val;
  }

  const ui = raw.userImpersonationLevel !== undefined ? raw.userImpersonationLevel : raw.user_impersonation_level;
  if (ui !== undefined) {
    const val = normalizeUserImpersonation(ui, null);
    if (!val) {
      if (onError) onError(`userImpersonationLevel 不支持 ${ui}（可选：${USER_IMPERSONATION_LEVELS.join(' / ')}）`);
    } else out.userImpersonationLevel = val;
  }

  const cr = raw.contextRelayMode !== undefined ? raw.contextRelayMode : raw.context_relay_mode;
  if (cr !== undefined) {
    const val = normalizeContextRelay(cr, null);
    if (!val) {
      if (onError) onError(`contextRelayMode 不支持 ${cr}（可选：${CONTEXT_RELAY_MODES.join(' / ')}）`);
    } else out.contextRelayMode = val;
  }

  const sb = raw.storyBooster !== undefined ? raw.storyBooster : raw.story_booster;
  if (sb !== undefined) {
    const val = normalizeKnobBool(sb, null);
    if (val === null) {
      if (onError) onError(`storyBooster 不支持 ${sb}（应为布尔值）`);
    } else out.storyBooster = val;
  }

  const mi = raw.multiImageReply !== undefined ? raw.multiImageReply : raw.multi_image_reply;
  if (mi !== undefined) {
    const val = normalizeKnobBool(mi, null);
    if (val === null) {
      if (onError) onError(`multiImageReply 不支持 ${mi}（应为布尔值）`);
    } else out.multiImageReply = val;
  }
  return out;
}

/** 根据当前旋钮，生成要追加到 writingRules 和 post_history 的真实指令。 */
export function buildKnobDirectives(knobs = {}, { history = [], state = null } = {}) {
  const normalized = { ...DEFAULT_KNOBS, ...normalizeKnobs(knobs) };
  const ruleExtras = [];

  if (normalized.positiveBiasLevel === 'medium') {
    ruleExtras.push('【互动基调：柔和】保持人设前提下，多留心「你」的意图与微表情，给予更容易接话、有回旋余地的反应。');
  } else if (normalized.positiveBiasLevel === 'high') {
    ruleExtras.push('【互动基调：积极】角色倾向信任、欣赏或亲近「你」；冲突更多转为试探与牵挂，尽量给出正面推动。');
  }

  if (normalized.userImpersonationLevel === 'limited') {
    ruleExtras.push('【防代演：严格】只写自己角色与环境的反应，禁止代替「你」开口、做决定或描写「你」的心理与动作；写到需要「你」回应处即收笔。');
  } else if (normalized.userImpersonationLevel === 'allowed') {
    ruleExtras.push('【节奏代演：允许】为保证文学与场景连贯，在不违背玩家明示意图的前提下可轻量描写「你」的自然过渡动作与反应。');
  }

  const postParts = [];
  if (normalized.contextRelayMode === 'auto') {
    ruleExtras.push('【上下文接力】本轮严格承接上一轮结尾的物理位置、人物姿态与手持物/时间线索，禁止凭空跳场或忘记已交接的物品与约定。');
    const tail = Array.isArray(history) && history.length ? history[history.length - 1] : null;
    const tailText = String(tail?.body ?? tail?.content ?? '').replace(/\s+/g, ' ').trim();
    const tailHint = tailText ? `上轮尾声：「${tailText.slice(-140)}」` : '';
    const statePairs = state && typeof state === 'object'
      ? Object.entries(state).filter(([, v]) => v !== '' && v != null).slice(0, 6).map(([k, v]) => `${k}=${v}`)
      : [];
    const stateHint = statePairs.length ? `现场状态：${statePairs.join(' · ')}` : '';
    const bits = [tailHint, stateHint].filter(Boolean);
    if (bits.length) postParts.push(`【接力锚点】\n${bits.join('\n')}`);
  }

  if (normalized.storyBooster) {
    ruleExtras.push('【故事助推器（Story Booster）】不要停留在单一静态对话或原地客套：每轮主动推进剧情展开一步——可通过角色采取实质行动、改变场景细节/时间、揭示新线索或引入微小突发变量来打破停滞，同时不替「你」做决定。');
    postParts.push('【剧情助推】本轮务必推进具体事件进展或情绪/场景变化，避免复述上一轮内容。');
  }

  return {
    knobs: normalized,
    rulesAppend: ruleExtras.join('\n'),
    postHistoryAppend: postParts.join('\n\n'),
  };
}
