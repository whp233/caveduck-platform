// SillyTavern 对话预设包（Prompt Preset）解析与归一化，含内置精简写作预设（prompt-diet）。
import { SYSTEM_BASE, DEFAULT_RULES } from './prompt.js';

export const BUILTIN_PROMPT_PRESETS = {
  'builtin-default': {
    id: 'builtin-default',
    name: '标准平衡（平台默认）',
    description: '完整 12 段角色设定 + 状态协议 + 长期记忆平衡拼装。',
    systemBase: SYSTEM_BASE,
    writingRules: DEFAULT_RULES,
    postHistory: '',
    promptDiet: false,
    builtIn: true,
  },
  'builtin-novel-direct': {
    id: 'builtin-novel-direct',
    name: '默认·小说直写（减负版）',
    description: '移植自 tavern-home 精简写作策略：去掉冗余元话语规则，直接高密度叙事。',
    systemBase: 'Continue the scene faithfully. 直接写小说正文，保持角色声线与动作细节，不解释规则。',
    writingRules: '写作要点：每轮写一个有画面感的完整节拍；只写当场角色行为与对话，不替 {{user}} 决定。',
    postHistory: '',
    promptDiet: true,
    builtIn: true,
  },
};

function normalizeOrderedPrompts(raw = {}) {
  const prompts = Array.isArray(raw.prompts) ? raw.prompts.filter((p) => p && typeof p === 'object') : [];
  if (!prompts.length) return [];

  const byId = new Map();
  for (const p of prompts) {
    if (p.identifier) byId.set(String(p.identifier), p);
  }

  // 支持 ST 的 prompt_order[]: [{ character_id?, order: [{ identifier, enabled }] }]
  let ordered = [];
  if (Array.isArray(raw.prompt_order) && raw.prompt_order.length) {
    const pickedOrder = raw.prompt_order.find((o) => Array.isArray(o?.order))?.order ?? raw.prompt_order;
    const seen = new Set();
    for (const item of pickedOrder) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.identifier ?? '');
      const found = byId.get(id);
      if (!found) continue;
      seen.add(id);
      ordered.push({
        ...found,
        enabled: item.enabled !== undefined ? item.enabled !== false : found.enabled !== false,
      });
    }
    for (const p of prompts) {
      const id = String(p.identifier ?? '');
      if (!id || !seen.has(id)) ordered.push(p);
    }
  } else {
    ordered = prompts;
  }

  return ordered.filter((p) => p.enabled !== false && !p.marker && String(p.content ?? '').trim());
}

/**
 * 解析 SillyTavern OpenAI/Chat Completion Preset JSON 或本平台预设 JSON，
 * 归一化为 { name, description, systemBase, writingRules, postHistory, temperature?, maxTokens?, budget?, promptDiet?, raw }.
 */
export function parsePromptPreset(rawInput, { fallbackName = '导入预设' } = {}) {
  let obj = rawInput;
  if (typeof rawInput === 'string') {
    obj = JSON.parse(rawInput.replace(/^\uFEFF/, ''));
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('预设必须是 JSON 对象');
  }

  const ordered = normalizeOrderedPrompts(obj);
  const name = String(obj.name ?? obj.preset_name ?? fallbackName).trim() || fallbackName;

  // 若直接给了本平台字段，原样规范化
  if (!ordered.length && (obj.systemBase !== undefined || obj.writingRules !== undefined || obj.postHistory !== undefined)) {
    return {
      name,
      description: String(obj.description ?? '').trim(),
      systemBase: String(obj.systemBase ?? '').trim(),
      writingRules: String(obj.writingRules ?? '').trim(),
      postHistory: String(obj.postHistory ?? '').trim(),
      promptDiet: !!obj.promptDiet,
      ...(Number.isFinite(Number(obj.temperature)) ? { temperature: Number(obj.temperature) } : {}),
      ...(Number.isFinite(Number(obj.maxTokens ?? obj.openai_max_tokens)) ? { maxTokens: Number(obj.maxTokens ?? obj.openai_max_tokens) } : {}),
      ...(Number.isFinite(Number(obj.budget ?? obj.openai_max_context)) ? { budget: Number(obj.budget ?? obj.openai_max_context) } : {}),
      promptsCount: 0,
    };
  }

  if (!ordered.length) {
    throw new Error('预设里没有找到有效的提示词条目（需要 prompts 数组或 systemBase/writingRules/postHistory）');
  }

  const systemParts = [];
  const rulesParts = [];
  const postHistoryParts = [];

  for (const p of ordered) {
    const id = String(p.identifier ?? '').toLowerCase();
    const pName = String(p.name ?? '').toLowerCase();
    const content = String(p.content ?? '').trim();
    const isPost = id.includes('jailbreak') || id === 'nsfw' || id.includes('post_history') || id.includes('posthistory')
      || pName.includes('jailbreak') || pName.includes('post-history') || pName.includes('破限')
      || (Number(p.injection_position) === 1 && Number(p.injection_depth ?? 99) <= 2);
    const isMain = id === 'main' || pName === 'main prompt' || pName === 'main';
    if (isMain) systemParts.push(content);
    else if (isPost) postHistoryParts.push(content);
    else rulesParts.push(content);
  }

  if (!systemParts.length && rulesParts.length) {
    systemParts.push(rulesParts.shift());
  }

  const out = {
    name,
    description: String(obj.description ?? `ST 预设 · 含 ${ordered.length} 个启用段落`).trim(),
    systemBase: systemParts.join('\n\n'),
    writingRules: rulesParts.join('\n\n'),
    postHistory: postHistoryParts.join('\n\n'),
    promptDiet: false,
    promptsCount: ordered.length,
  };
  if (Number.isFinite(Number(obj.temperature))) out.temperature = Number(obj.temperature);
  if (Number.isFinite(Number(obj.openai_max_tokens))) out.maxTokens = Number(obj.openai_max_tokens);
  if (Number.isFinite(Number(obj.openai_max_context))) out.budget = Number(obj.openai_max_context);
  return out;
}

export function resolveBuiltinPreset(id) {
  return BUILTIN_PROMPT_PRESETS[id] ?? null;
}
