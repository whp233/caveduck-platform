// 写卡快捷预设与 AI 写卡向导（需求 3：写卡极便利）。
//
// 三套预设可直接套进空白卡或已有卡（默认「只填空白段，不覆盖手写内容」）：
//   1. dzmm        —— DZMM 分层设定文档体（含第二 NPC 反应 + 逐字台词槽位）
//   2. caveduck    —— Caveduck 互动剧本 + 即用状态栏模板（TIME/DATE/AFF_A/MEMO）
//   3. sillytavern —— ST 经典 {{char}}/{{user}} 叙事与 <START> 示例对话
import { blankCard, normalizeCard } from './card.js';
import { readSections, writeSections, writeWidget } from './sections.js';
import { writeCharacterBook } from './lorebook.js';
import { extractJsonObject, isPlainObject } from './json.js';

export const DEFAULT_WIDGET_TEMPLATE = [
  '<div class="status-card">',
  '  <div><strong>{{txt_time}}</strong> {{DATE}} {{TIME}}</div>',
  '  <div><strong>{{txt_aff}}</strong> {{AFF_A}}</div>',
  '  <div><strong>{{txt_memo}}</strong> {{MEMO}}</div>',
  '</div>',
].join('\n');

export const DEFAULT_WIDGET_SPEC = {
  template: DEFAULT_WIDGET_TEMPLATE,
  stateVars: ['DATE', 'TIME', 'AFF_A', 'MEMO'],
  labels: { txt_time: '时刻', txt_aff: '好感', txt_memo: '心迹' },
  varDoc: {
    DATE: '日期（如 11月4日）',
    TIME: '24小时制时刻 HH:MM，只能前进',
    AFF_A: '0-100 好感度整数，单轮变化不超过 5',
    MEMO: '角色此刻未说出口的短评或备忘（≤30字）',
  },
};

export const CARD_PRESETS = {
  dzmm: {
    id: 'dzmm',
    name: 'DZMM 分层设定风',
    summary: '细颗粒分层设定 + 内心吐槽/行为惯性 + 同场附属 NPC 逐字台词',
    sections: {
      basic: {
        identity: '身份标签：[时代/阵营] · [核心反差] · [社会地位]',
        age: '',
        gender: '',
        height: '',
      },
      appearance: {
        text: '- 身高与体型：\n- 发色与瞳色：\n- 五官气质：\n- 常见衣着与细节：',
      },
      backstory: {
        text: '【过往经历 / 前世背景】\n\n【记忆锚点（会触发应激或态度改变的关键词/事物）】\n- ',
      },
      personality: {
        core: '【性格核心】[核心矛盾，如：表面顺从实则警觉]',
        detail: '【社交模式】\n\n【内心世界（不轻易示人的想法与联想）】',
      },
      speech: {
        style: '语速、敬称/自称、句长特点',
        catchphrases: '',
        voice: '',
        example: '（面对玩家）\n「……」\n\n（同场次要 NPC 逐字台词示例，写清场景触发条件）\nNPC甲：「……」',
      },
      habits: {
        text: '- 紧张时的小动作：\n- 遇到试探/压迫的本能反应：',
      },
      life: {
        text: '【现世日常】\n【当前处境与特殊状态】',
      },
      worldview: {
        text: '对周围阶层、秩序或主要冲突的真实立场',
      },
      relationship: {
        text: '对 {{user}} 的初始认知、警戒度与潜在羁绊线',
      },
      secrets: {
        text: '表面设定下隐藏的核心秘密或第二人格动机',
        trigger: '信任度达到阈值、独处且提及记忆锚点时松口',
      },
      guidelines: {
        tone: '细腻写实，心理与动作对照描写',
        narration: '第三人称近景跟拍，保留感官与微表情细节',
        pace: '慢热拉扯，允许短沉默与回避眼神',
        ending: '停在对方反应前的半拍，留出对话接缝',
        nsfw: '',
      },
    },
    fields: {
      scenario: '当前场景：\n时间： / 地点： / 同场人物：',
      first_mes: '（开场描写：环境声音与光线先落定，角色正在做什么，直到注意到 {{user}} 走近——停在第一句话刚落的位置。）',
      mes_example: '<START>\n{{user}}：……\n{{char}}：……\n',
    },
    lorebook: [
      {
        name: '同场附属人物',
        keys: ['旁人', '侍女', '同事'],
        constant: false,
        content: '【附属 NPC 简档】身份、对主角的态度、常用施压/试探台词（写清何时会退场或切换姿态）。',
      },
    ],
  },

  caveduck: {
    id: 'caveduck',
    name: 'Caveduck 互动剧本 + 状态栏',
    summary: '适配本地 12 段提示词，附带立即可用的时刻/好感/心迹状态栏',
    sections: {
      basic: { identity: '核心职业 / 身份', age: '', gender: '', height: '' },
      appearance: { text: '一眼能记住的视觉锚点（神态、着装质感、随身物件）' },
      backstory: { text: '决定主角当下选择的关键旧事' },
      personality: { core: '核心特质（1–2 个鲜明词）', detail: '反差面与软肋' },
      speech: { style: '用词习惯与停顿感', catchphrases: '', voice: '', example: '「你先说，我在听。」' },
      habits: { text: '情绪波动时反复出现的小动作' },
      life: { text: '日常作息与偏爱的地点/物品' },
      relationship: { text: '与 {{user}} 的初始关系与称呼方式' },
      secrets: { text: '只有深入互动才会揭开的隐情', trigger: '好感 ≥ 40 或触发特定关键词后逐步显露' },
      guidelines: {
        tone: '自然口语与动作交替，不走大段说教',
        narration: '保持在场感，先写感官反应再开口',
        pace: '每轮推进一个小动作或一条新信息',
        ending: '把选择权交回给 {{user}}',
      },
    },
    fields: {
      scenario: '【开场境况】地点、氛围与两人此刻的关系起点。',
      first_mes: '灯影落下来的时候，对方抬头看了 {{user}} 一眼，手里动作顿住。\n\n「比约定的时间晚了五分钟。」',
      mes_example: '',
    },
    widget: DEFAULT_WIDGET_SPEC,
  },

  sillytavern: {
    id: 'sillytavern',
    name: 'SillyTavern 标准叙事卡',
    summary: '经典大口袋 {{char}} / {{user}} 结构 + <START> 对话范例 + 世界书条目',
    sections: {
      basic: { identity: '角色定位' },
      guidelines: {
        tone: '紧扣示例对话的文风与句式密度',
        narration: '使用 {{char}} 与 {{user}} 锚定称谓',
      },
    },
    fields: {
      description: '[Name: {{char}}]\n[Appearance: ]\n[Traits: ]\n[Background: ]',
      personality: '核心性格关键词与行为底线',
      scenario: '当前时间线与两人交汇的舞台',
      first_mes: '*夜色还未散尽。*\n\n「总算找到你了，{{user}}。」',
      mes_example: '<START>\n{{user}}: 你一直在这里等我？\n{{char}}: *把冷掉的茶推到一旁，抬起眼。*「不然呢？门没锁。」',
    },
    lorebook: [
      {
        name: '关键设定补充',
        keys: ['地点', '秘密'],
        constant: false,
        content: '当对话提到上述关键词时自动注入的补充事实。',
      },
    ],
  },
};

export function listPresets() {
  return Object.values(CARD_PRESETS).map((p) => ({
    id: p.id,
    name: p.name,
    summary: p.summary,
    hasWidget: !!p.widget,
    loreCount: Array.isArray(p.lorebook) ? p.lorebook.length : 0,
  }));
}

/**
 * 把某套预设套用到角色卡（默认仅填充空段，overwrite=true 时覆盖）。
 */
export function applyPreset(card, presetId, { overwrite = false, name } = {}) {
  const preset = CARD_PRESETS[presetId];
  if (!preset) {
    throw Object.assign(new Error(`未知预设：${presetId}（可选：${Object.keys(CARD_PRESETS).join(' / ')}）`), { status: 400 });
  }
  const base = card ? normalizeCard(card).card : blankCard(name || '未命名');
  let next = structuredClone(base);
  if (name && (!next.data.name || next.data.name === '未命名' || overwrite)) {
    next.data.name = String(name).trim();
  }

  // 1) 12 段：只在当前空或 overwrite 时写入
  const curSections = readSections(next);
  const sectionPatch = {};
  for (const [secKey, fields] of Object.entries(preset.sections ?? {})) {
    const patchFields = {};
    for (const [fk, val] of Object.entries(fields ?? {})) {
      const existing = String(curSections[secKey]?.[fk] ?? '').trim();
      if (overwrite || !existing) patchFields[fk] = val;
    }
    if (Object.keys(patchFields).length) sectionPatch[secKey] = patchFields;
  }
  if (Object.keys(sectionPatch).length) next = writeSections(next, sectionPatch);

  // 2) 基础大口袋字段
  for (const [fk, val] of Object.entries(preset.fields ?? {})) {
    if (overwrite || !String(next.data[fk] ?? '').trim()) {
      next.data[fk] = val;
    }
  }

  // 3) 世界书与状态栏
  const existingEntries = next.data.character_book?.entries ?? [];
  if (preset.lorebook?.length && (overwrite || !existingEntries.length)) {
    next = writeCharacterBook(next, preset.lorebook);
  }
  if (preset.widget && (overwrite || !next.data.extensions?.widget?.template)) {
    next = writeWidget(next, preset.widget);
  }

  return normalizeCard(next).card;
}

/** 构造「一句话灵感 -> 完整角色卡」的 LLM 提示词。 */
export function buildWizardMessages({ concept = '', name = '', presetId = 'caveduck' } = {}) {
  const preset = CARD_PRESETS[presetId] ?? CARD_PRESETS.caveduck;
  const specPrompt = [
    '【任务：向导写卡】',
    `请根据用户的简短构思，按「${preset.name}」风格生成一张立即可聊的角色卡，严格输出一个 JSON 对象，不要任何解释或多余文字。`,
    'JSON 字段结构：',
    '{',
    '  "name": "角色名",',
    '  "tags": ["标签1", "标签2", "标签3"],',
    '  "fields": {',
    '    "description": "角色完整设定概述",',
    '    "personality": "性格核心与反差",',
    '    "scenario": "当前初始场景",',
    '    "first_mes": "有画面感的第一轮开场白",',
    '    "mes_example": "<START>\\n{{user}}：……\\n{{char}}：……"',
    '  },',
    '  "alternate_greetings": ["备选开场白"],',
    '  "sections": {',
    '    "basic": { "identity": "身份标签", "age": "", "gender": "", "height": "" },',
    '    "appearance": { "text": "分项外貌细节" },',
    '    "backstory": { "text": "过往经历与记忆锚点" },',
    '    "personality": { "core": "性格核心", "detail": "细节、社交模式与内心矛盾" },',
    '    "speech": { "style": "说话风格", "catchphrases": "", "voice": "声线", "example": "至少两句带语气的逐字台词" },',
    '    "habits": { "text": "动作习惯与应激反应" },',
    '    "life": { "text": "当前处境与日常作息" },',
    '    "worldview": { "text": "世界观与立场" },',
    '    "relationship": { "text": "与玩家的初始关系" },',
    '    "secrets": { "text": "核心秘密", "trigger": "揭露条件" },',
    '    "guidelines": { "tone": "文风基调", "narration": "视角与感官", "pace": "推进节奏", "ending": "收尾习惯" }',
    '  },',
    '  "lorebook": [ { "name": "条目名", "keys": ["关键词1", "关键词2"], "constant": false, "content": "条目设定正文" } ]',
    '}',
  ].join('\n');

  const userLines = [];
  if (name) userLines.push(`指定角色名：${name}`);
  userLines.push(`风格偏好：${preset.name}（${preset.summary}）`);
  userLines.push(`构思描述：${String(concept || '一个让人印象深刻的互动叙事角色').trim()}`);

  return [
    { role: 'system', content: specPrompt },
    { role: 'user', content: userLines.join('\n') },
  ];
}

/** 解析 AI 生成卡结果并与预设骨架合并，产出合规 V3 卡。 */
export function assembleWizardCard({ text = '', name = '', presetId = 'caveduck', baseCard = null } = {}) {
  const obj = extractJsonObject(text);
  const starter = applyPreset(baseCard || blankCard(name || obj?.name || '未命名'), presetId, {
    overwrite: false,
    name: name || obj?.name,
  });
  if (!obj) return { card: starter, parsed: false };

  let next = structuredClone(starter);
  if (obj.name && String(obj.name).trim() && !name) next.data.name = String(obj.name).trim();
  if (Array.isArray(obj.tags) && obj.tags.length) {
    next.data.tags = [...new Set(obj.tags.map((t) => String(t).trim()).filter(Boolean))];
  }
  const fields = isPlainObject(obj.fields) ? obj.fields : obj;
  for (const fk of ['description', 'personality', 'scenario', 'first_mes', 'mes_example']) {
    if (typeof fields[fk] === 'string' && fields[fk].trim()) {
      next.data[fk] = fields[fk].trim();
    }
  }
  if (Array.isArray(obj.alternate_greetings)) {
    const alts = obj.alternate_greetings.map((s) => String(s ?? '').trim()).filter(Boolean);
    if (alts.length) next.data.alternate_greetings = alts;
  }
  if (isPlainObject(obj.sections)) {
    next = writeSections(next, obj.sections);
  }
  if (Array.isArray(obj.lorebook) && obj.lorebook.length) {
    const existing = next.data.character_book?.entries ?? [];
    next = writeCharacterBook(next, [...existing.filter((e) => !/示例|补充/.test(e.name || '')), ...obj.lorebook]);
  }
  return { card: normalizeCard(next).card, parsed: true };
}
