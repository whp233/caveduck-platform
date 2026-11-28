// 提卡 / 归纳引擎（需求 1）：从其它平台导出、调试 JSON、聊天记录或设定文本归纳出本地 V3 卡。
//
// 支持自动识别并解析五种输入源：
//   1. caveduck-debug     Caveduck /api/chat/debug 或 chat-session / 导出 JSON
//                         （含 prompts.{world_scenario,char_persona,secrets,user_note} + rag.{lores,examples}）
//   2. eden-chat          Eden Chat 对话导出（messages + work / character / userNoteGroups）
//   3. sillytavern-jsonl  SillyTavern .jsonl 对话记录（每行一条 JSON，含 swipes / state 轨迹）
//   4. dzmm-doc           DZMM 分层设定文档体（姓名/身份标签/外貌特征/性格核心/... + 同卡附属 NPC）
//   5. raw-text           普通对话文本 / 散文设定片段（按「用户/角色」拆轮后交模型归纳）
//
// 纯逻辑模块：不碰数据库与网络；需要 LLM 时只产出 buildDeriveMessages() 并吃 assembleDerivedCard()。
import { blankCard, normalizeCard, validateCard } from './card.js';
import { writeSections, writeWidget } from './sections.js';
import { writeCharacterBook } from './lorebook.js';
import { splitState } from './state.js';
import { extractJsonObject, isPlainObject } from './json.js';
import { DEFAULT_WIDGET_TEMPLATE } from './presets.js';

export const SOURCE_FORMATS = /** @type {const} */ ([
  'caveduck-debug', 'eden-chat', 'sillytavern-jsonl', 'dzmm-doc', 'raw-text',
]);

// ---- 格式识别与确定性解析 -------------------------------------------------

function parseJsonLines(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 1) return null;
  const rows = [];
  for (const line of lines) {
    if (!line.startsWith('{')) return null;
    try { rows.push(JSON.parse(line)); } catch { return null; }
  }
  return rows.length ? rows : null;
}

const DZMM_KEYS = [
  '身份标签', '前世背景', '现世身份', '外貌特征', '性格核心',
  '社交模式', '内心世界', '行为习惯', '记忆锚点', '当前处境', '特殊状态',
];

function isDzmmDoc(text) {
  const s = String(text ?? '');
  if (s.includes('《角色卡设定文件》')) return true;
  let hits = 0;
  for (const k of DZMM_KEYS) {
    if (new RegExp(`^\\s*${k}[：:]`, 'm').test(s)) hits++;
  }
  return hits >= 3;
}

export function detectSourceFormat(input, filename = '') {
  if (isPlainObject(input)) {
    if (input.prompts || input.rag || input.chat_session || input.char_persona || input.world_scenario) {
      return 'caveduck-debug';
    }
    if (input.conversation || input.userNoteGroups || (Array.isArray(input.messages) && input.work)) {
      return 'eden-chat';
    }
    if (Array.isArray(input.messages)) {
      return input.messages.some((m) => m?.chat_content_id || m?.character_uuid) ? 'caveduck-debug' : 'eden-chat';
    }
    return 'raw-text';
  }
  if (Array.isArray(input)) {
    if (input.some((m) => 'mes' in (m ?? {}) && 'is_user' in (m ?? {}))) return 'sillytavern-jsonl';
    return 'eden-chat';
  }

  const raw = String(input ?? '').replace(/^\uFEFF/, '').trim();
  if (!raw) return 'raw-text';

  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const obj = JSON.parse(raw);
      return detectSourceFormat(obj, filename);
    } catch { /* 可能是 JSONL */ }
  }

  const jsonl = parseJsonLines(raw);
  if (jsonl && (jsonl.some((r) => 'mes' in r || 'is_user' in r || 'character_name' in r))) {
    return 'sillytavern-jsonl';
  }
  if (isDzmmDoc(raw)) return 'dzmm-doc';
  return 'raw-text';
}

function collectStateTrajectory(turns = []) {
  const trajectory = [];
  const varSet = new Set();
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.role !== 'assistant') continue;
    const { patch, found } = splitState(t.text);
    if (found && Object.keys(patch).length) {
      trajectory.push({ turn: i, patch });
      for (const k of Object.keys(patch)) {
        if (!k.startsWith('txt_')) varSet.add(k);
      }
    }
  }
  return { trajectory, stateVars: [...varSet] };
}

function parseCaveduckDebug(obj, { name = '' } = {}) {
  const prompts = isPlainObject(obj.prompts) ? obj.prompts : obj;
  const rag = isPlainObject(obj.rag) ? obj.rag : {};
  const charObj = isPlainObject(obj.character) ? obj.character : {};
  const sessionObj = isPlainObject(obj.chat_session) ? obj.chat_session : obj;

  const charName = name
    || charObj.name
    || sessionObj.character_name
    || sessionObj.title
    || obj.name
    || '未命名角色';

  const charPersona = String(prompts.char_persona ?? charObj.description ?? '').trim();
  const worldScenario = String(prompts.world_scenario ?? charObj.scenario ?? '').trim();
  const secrets = String(prompts.secrets ?? '').trim();
  const userNote = String(prompts.user_note ?? '').trim();
  // rag.examples 是「本次检索命中的示例快照」，结构为 { query, answer, score, coef, bias }，
  // 不是卡内全量 mes_example。只取 answer 并把 query 留作触发语境；同一条可能被命中多次，按文本去重。
  const exampleSeen = new Set();
  const rawExamples = Array.isArray(rag.examples)
    ? rag.examples.map((x) => {
      if (typeof x === 'string') return x.trim();
      const answer = String(x?.answer ?? x?.content ?? x?.text ?? '').trim();
      if (!answer) return '';
      const query = String(x?.query ?? '').trim();
      return query ? `${query}
${answer}` : answer;
    }).filter((s) => s && !exampleSeen.has(s) && exampleSeen.add(s))
    : [];

  const lores = [];
  for (const item of [...(rag.lores ?? []), ...(charObj.lores ?? []), ...(charObj.lorebook ?? [])]) {
    if (!item) continue;
    if (typeof item === 'string') {
      lores.push({ name: '词条', keys: [], constant: true, content: item });
      continue;
    }
    const content = String(item.content ?? item.description ?? item.text ?? '').trim();
    if (!content) continue;
    lores.push({
      name: String(item.name ?? item.title ?? item.keyword ?? '词条'),
      keys: item.keys ?? item.keywords ?? [],
      constant: item.constant === true || !(item.keys?.length || item.keywords?.length),
      content,
    });
  }

  const msgsRaw = Array.isArray(obj.messages) ? obj.messages : (Array.isArray(sessionObj.messages) ? sessionObj.messages : []);
  const transcript = msgsRaw.map((m) => ({
    role: (m.role === 'user' || m.sender === 'user' || m.is_user) ? 'user' : 'assistant',
    speaker: (m.role === 'user' || m.is_user) ? '你' : charName,
    text: String(m.content ?? m.body ?? m.text ?? '').trim(),
  })).filter((t) => t.text);

  const prologues = [charObj.first_mes, ...(Array.isArray(charObj.prologues) ? charObj.prologues : []), ...(Array.isArray(charObj.alternate_greetings) ? charObj.alternate_greetings : [])]
    .map((p) => (typeof p === 'string' ? p : p?.content ?? p?.text ?? ''))
    .map((s) => s.trim())
    .filter(Boolean);

  const firstMes = prologues[0] ?? (transcript[0]?.role === 'assistant' ? transcript[0].text : '');
  const altGreetings = prologues.slice(1);
  const { trajectory, stateVars } = collectStateTrajectory(transcript);

  return {
    sourceFormat: 'caveduck-debug',
    nameHint: charName,
    sections: {
      basic: charObj.identity ? { identity: String(charObj.identity) } : {},
      personality: charPersona ? { core: charPersona.slice(0, 300), detail: charPersona } : {},
      secrets: secrets ? { text: secrets } : {},
      relationship: userNote ? { text: userNote } : {},
      life: worldScenario ? { text: worldScenario } : {},
    },
    fields: {
      name: charName,
      description: charPersona,
      scenario: worldScenario,
      first_mes: firstMes,
      mes_example: rawExamples.join('\n\n'),
      tags: Array.isArray(charObj.tags) ? charObj.tags : ['caveduck-derive'],
      creator_notes: '从 Caveduck debug / session 数据提取导入。',
    },
    alternateGreetings: altGreetings,
    lorebookEntries: lores,
    world: worldScenario ? { name: `${charName} 世界观`, description: worldScenario } : null,
    transcript,
    stateTrajectory: trajectory,
    stateVars,
    needsLlm: !charPersona && transcript.length > 0,
    warnings: rawExamples.length
      ? ['rag.examples 是服务端本次检索命中的示例快照，不等于卡内全量示例对话；已按 answer 去重。']
      : [],
  };
}

function parseEdenChat(obj, { name = '' } = {}) {
  const arr = Array.isArray(obj) ? obj : (Array.isArray(obj?.messages) ? obj.messages : []);
  const work = isPlainObject(obj?.work) ? obj.work : (isPlainObject(obj?.character) ? obj.character : {});
  const conv = isPlainObject(obj?.conversation) ? obj.conversation : {};
  const noteGroups = Array.isArray(obj?.userNoteGroups) ? obj.userNoteGroups
    : (Array.isArray(obj?.notes) ? [{ notes: obj.notes }] : []);

  const charName = name
    || work.name || work.title || conv.workTitle || conv.title || obj?.name || '未命名角色';

  const lores = [];
  for (const g of noteGroups) {
    const list = Array.isArray(g?.notes) ? g.notes : (isPlainObject(g) ? [g] : []);
    for (const n of list) {
      const content = String(n?.content ?? n?.description ?? '').trim();
      if (!content) continue;
      const mode = String(n?.triggerMode ?? n?.trigger_mode ?? 'keyword').toLowerCase();
      lores.push({
        name: String(n?.title ?? n?.name ?? g?.name ?? 'User Note'),
        keys: n?.keywords ?? n?.keys ?? [],
        constant: mode === 'always' || n?.constant === true,
        enabled: n?.enabled !== false && n?.isEnabled !== false,
        content,
      });
    }
  }

  const transcript = arr.map((m) => {
    const isUser = m?.role === 'user' || m?.sender === 'user' || m?.isUser === true;
    return {
      role: isUser ? 'user' : 'assistant',
      speaker: isUser ? '你' : (m?.characterName || charName),
      text: String(m?.content ?? m?.text ?? m?.body ?? '').trim(),
    };
  }).filter((t) => t.text);

  const firstMes = String(work.firstMessage ?? work.first_mes ?? work.prologue ?? transcript.find((t) => t.role === 'assistant')?.text ?? '').trim();
  const desc = String(work.description ?? work.summary ?? conv.description ?? '').trim();
  const { trajectory, stateVars } = collectStateTrajectory(transcript);

  return {
    sourceFormat: 'eden-chat',
    nameHint: charName,
    sections: desc ? { basic: { identity: desc.slice(0, 120) } } : {},
    fields: {
      name: charName,
      description: desc,
      scenario: String(work.scenario ?? conv.scenario ?? '').trim(),
      first_mes: firstMes,
      tags: Array.isArray(work.tags) ? work.tags : ['eden-derive'],
      creator_notes: '从 Eden Chat 对话与 User Notes 数据提取导入。',
    },
    alternateGreetings: [],
    lorebookEntries: lores,
    world: null,
    transcript,
    stateTrajectory: trajectory,
    stateVars,
    needsLlm: transcript.length > 0 && !desc,
    warnings: [],
  };
}

function parseSillyTavernJsonl(lines, { name = '' } = {}) {
  let header = {};
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const r = lines[i];
    if (i === 0 && ('character_name' in r || 'user_name' in r || 'chat_metadata' in r) && !('mes' in r)) {
      header = r;
    } else if ('mes' in r) {
      records.push(r);
    }
  }

  const firstCharRec = records.find((r) => !r.is_user && !r.is_system);
  const charName = name || header.character_name || firstCharRec?.name || '未命名角色';
  const transcript = records
    .filter((r) => !r.is_system)
    .map((r) => ({
      role: r.is_user ? 'user' : 'assistant',
      speaker: r.name || (r.is_user ? (header.user_name || '你') : charName),
      text: String(r.mes ?? '').trim(),
    }))
    .filter((t) => t.text);

  const swipes0 = Array.isArray(firstCharRec?.swipes)
    ? firstCharRec.swipes.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const firstMes = firstCharRec ? String(firstCharRec.mes ?? '').trim() : (swipes0[0] ?? '');
  const alternateGreetings = swipes0.filter((s) => s !== firstMes);

  const { trajectory, stateVars } = collectStateTrajectory(transcript);

  return {
    sourceFormat: 'sillytavern-jsonl',
    nameHint: charName,
    sections: {},
    fields: {
      name: charName,
      description: '',
      scenario: '',
      first_mes: firstMes,
      tags: ['st-log-derive'],
      creator_notes: `从 SillyTavern .jsonl 记录（${transcript.length} 轮）归纳导入。`,
    },
    alternateGreetings,
    lorebookEntries: [],
    world: null,
    transcript,
    stateTrajectory: trajectory,
    stateVars,
    needsLlm: true,
    warnings: transcript.length === 0 ? ['JSONL 里没有可读对话消息'] : [],
  };
}

function parseDzmmBlock(text) {
  const map = {};
  let currentKey = null;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const m = /^([A-Za-z0-9_\u4e00-\u9fa5]{2,12})[：:]\s*(.*)$/.exec(line.trim());
    if (m && !line.trim().startsWith('-')) {
      currentKey = m[1].trim();
      map[currentKey] = m[2].trim();
    } else if (currentKey && line.trim()) {
      map[currentKey] = map[currentKey] ? `${map[currentKey]}\n${line.trim()}` : line.trim();
    }
  }
  return map;
}

function parseDzmmDoc(text, { name = '' } = {}) {
  // 剥离常见的预填头《角色卡设定文件》\n---\n，避免把标题误切为主卡导致正文变成「附属人物」
  const body = String(text ?? '')
    .trim()
    .replace(/^《[^》\n]*设定[^》\n]*》\s*\r?\n---+\s*\r?\n/, '');
  // 允许附带第二 NPC（常见标记：--- 或 【同卡附带角色...】）
  const chunks = body
    .split(/(?:\r?\n---+\r?\n|\r?\n【同卡附带角色[^\n]*】\r?\n)/)
    .map((c) => c.trim())
    .filter(Boolean);
  const mainFields = parseDzmmBlock(chunks[0] ?? '');
  const charName = name || mainFields['姓名'] || '未命名角色';

  const backstoryParts = [];
  if (mainFields['前世背景']) backstoryParts.push(`前世背景：${mainFields['前世背景']}`);
  if (mainFields['身份背景']) backstoryParts.push(mainFields['身份背景']);
  if (mainFields['记忆锚点']) backstoryParts.push(`记忆锚点：${mainFields['记忆锚点']}`);

  const detailParts = [];
  if (mainFields['社交模式']) detailParts.push(`社交模式：${mainFields['社交模式']}`);
  if (mainFields['内心世界']) detailParts.push(`内心世界：${mainFields['内心世界']}`);

  const lifeParts = [];
  if (mainFields['现世身份']) lifeParts.push(`现世身份：${mainFields['现世身份']}`);
  if (mainFields['当前处境']) lifeParts.push(`当前处境：${mainFields['当前处境']}`);
  if (mainFields['特殊状态']) lifeParts.push(`特殊状态：${mainFields['特殊状态']}`);

  const lores = [];
  for (let i = 1; i < chunks.length; i++) {
    const body = chunks[i]?.trim();
    if (!body) continue;
    const npc = parseDzmmBlock(body);
    const npcName = npc['姓名'] || `附属人物${i}`;
    lores.push({
      name: `附属人物：${npcName}`,
      keys: [npcName],
      constant: false,
      content: body,
    });
  }

  return {
    sourceFormat: 'dzmm-doc',
    nameHint: charName,
    sections: {
      basic: {
        identity: mainFields['身份标签'] ?? '',
        age: mainFields['年龄'] ?? '',
      },
      appearance: { text: mainFields['外貌特征'] ?? '' },
      backstory: { text: backstoryParts.join('\n') },
      personality: {
        core: mainFields['性格核心'] ?? '',
        detail: detailParts.join('\n'),
      },
      habits: { text: mainFields['行为习惯'] ?? '' },
      life: { text: lifeParts.join('\n') },
      secrets: mainFields['秘密'] || mainFields['隐藏秘密'] ? { text: mainFields['秘密'] ?? mainFields['隐藏秘密'] } : {},
    },
    fields: {
      name: charName,
      description: String(chunks[0] ?? '').trim(),
      personality: [mainFields['性格核心'], mainFields['社交模式']].filter(Boolean).join('；'),
      scenario: [mainFields['当前处境'], mainFields['特殊状态']].filter(Boolean).join('；'),
      first_mes: '',
      tags: ['dzmm-derive'],
      creator_notes: '由 DZMM 分层设定文本直接解析导入。',
    },
    alternateGreetings: [],
    lorebookEntries: lores,
    world: null,
    transcript: [],
    stateTrajectory: [],
    stateVars: [],
    needsLlm: false,
    warnings: [],
  };
}

function parseRawText(text, { name = '' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const transcript = [];
  for (const line of lines) {
    const m = /^([^：:]{1,20})[：:]\s*(.+)$/.exec(line);
    if (!m) {
      if (transcript.length) transcript[transcript.length - 1].text += `\n${line}`;
      continue;
    }
    const speaker = m[1].trim();
    const isUser = /^(you|user|玩家|你|我)$/i.test(speaker);
    transcript.push({ role: isUser ? 'user' : 'assistant', speaker, text: m[2].trim() });
  }
  const firstSpeaker = transcript.find((t) => t.role === 'assistant')?.speaker;
  const charName = name || (firstSpeaker && !/^(assistant|char|角色|ai)$/i.test(firstSpeaker) ? firstSpeaker : '') || '未命名角色';
  const { trajectory, stateVars } = collectStateTrajectory(transcript);

  return {
    sourceFormat: 'raw-text',
    nameHint: charName,
    sections: {},
    fields: {
      name: charName,
      description: transcript.length ? '' : String(text ?? '').trim().slice(0, 1200),
      scenario: '',
      first_mes: transcript.find((t) => t.role === 'assistant')?.text ?? '',
      tags: ['text-derive'],
      creator_notes: '从原始文本 / 对话记录归纳导入。',
    },
    alternateGreetings: [],
    lorebookEntries: [],
    world: null,
    transcript,
    stateTrajectory: trajectory,
    stateVars,
    needsLlm: transcript.length > 0 || String(text ?? '').trim().length > 40,
    warnings: [],
  };
}

/** 统一解析入口：自动识别或按指定格式解析成中间材料包。 */
export function parseChatSource(input, { format = 'auto', filename = '', name = '' } = {}) {
  const fmt = format && format !== 'auto' ? format : detectSourceFormat(input, filename);
  if (fmt === 'caveduck-debug') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseCaveduckDebug(obj, { name });
  }
  if (fmt === 'eden-chat') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseEdenChat(obj, { name });
  }
  if (fmt === 'sillytavern-jsonl') {
    const lines = Array.isArray(input) ? input : (parseJsonLines(String(input ?? '').replace(/^\uFEFF/, '')) ?? []);
    return parseSillyTavernJsonl(lines, { name });
  }
  if (fmt === 'dzmm-doc') {
    return parseDzmmDoc(String(input ?? ''), { name });
  }
  return parseRawText(typeof input === 'string' ? input : JSON.stringify(input ?? ''), { name });
}

// ---- LLM 归纳提示词与合成 -------------------------------------------------

function sampleTranscript(transcript = [], maxChars = 10000) {
  if (!transcript.length) return '';
  const fmt = (t) => `${t.speaker || (t.role === 'user' ? '你' : '角色')}：${t.text.slice(0, 500)}`;
  const all = transcript.map(fmt);
  const full = all.join('\n');
  if (full.length <= maxChars) return full;

  // 采样首段 + 中段 + 尾段，兼顾人物初见与后期关系演变
  const head = all.slice(0, 8);
  const tail = all.slice(-8);
  const midIdx = Math.floor(all.length / 2);
  const mid = all.slice(Math.max(8, midIdx - 3), Math.min(all.length - 8, midIdx + 3));
  return [...head, '……（中略）……', ...mid, '……（中略）……', ...tail].join('\n').slice(0, maxChars);
}

/** 生成「角色卡归纳」提示词，交给 provider.complete() 执行。 */
export function buildDeriveMessages(parsed, { name = '', style = 'caveduck' } = {}) {
  const targetName = name || parsed.nameHint || '角色';
  const transcriptText = sampleTranscript(parsed.transcript);
  const loreSummary = (parsed.lorebookEntries ?? [])
    .slice(0, 12)
    .map((e) => `- [${e.name}] (${(e.keys ?? []).join(',')}): ${e.content.slice(0, 200)}`)
    .join('\n');

  const system = [
    '【任务：角色卡归纳】',
    '你是资深互动小说角色卡逆向归纳师。根据提供的对话记录与已有碎片设定，还原一张可直接用于本地叙事引擎的完整角色卡。',
    '只输出一个合法 JSON 对象，不要附加 markdown 说明或注释：',
    '{',
    '  "name": "角色名",',
    '  "tags": ["标签1", "标签2"],',
    '  "fields": {',
    '    "description": "角色设定精炼概述",',
    '    "personality": "性格关键词与行为逻辑",',
    '    "scenario": "两人当前所处的初始舞台",',
    '    "first_mes": "开场白（忠于原对话口吻）",',
    '    "mes_example": "提炼 2 轮最具声音辨识度的对话范例"',
    '  },',
    '  "sections": {',
    '    "basic": { "identity": "", "age": "", "gender": "", "height": "" },',
    '    "appearance": { "text": "" },',
    '    "backstory": { "text": "" },',
    '    "personality": { "core": "", "detail": "" },',
    '    "speech": { "style": "", "catchphrases": "", "voice": "", "example": "" },',
    '    "habits": { "text": "" },',
    '    "life": { "text": "" },',
    '    "worldview": { "text": "" },',
    '    "relationship": { "text": "" },',
    '    "secrets": { "text": "", "trigger": "" },',
    '    "guidelines": { "tone": "", "narration": "", "pace": "", "ending": "" },',
    '    "publicDesc": { "text": "" }',
    '  },',
    '  "lorebook": [ { "name": "条目名", "keys": ["触发词"], "constant": false, "content": "设定事实" } ]',
    '}',
  ].join('\n');

  const userParts = [
    `目标角色：${targetName}`,
    `来源格式：${parsed.sourceFormat} · 风格偏好：${style}`,
  ];
  if (parsed.fields?.description) userParts.push(`已知描述：\n${parsed.fields.description.slice(0, 2000)}`);
  if (parsed.fields?.scenario) userParts.push(`已知场景：\n${parsed.fields.scenario.slice(0, 1000)}`);
  if (loreSummary) userParts.push(`已知世界书/笔记：\n${loreSummary}`);
  if (parsed.stateVars?.length) userParts.push(`观察到的状态变量轨迹：${parsed.stateVars.join(', ')}`);
  if (transcriptText) userParts.push(`对话记录节选：\n${transcriptText}`);

  return [
    { role: 'system', content: system },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

/** 把「确定性解析 + LLM 返回」合成为标准 chara_card_v3。 */
export function assembleDerivedCard(parsed, llmResponseText = null, { name = '', usedLlm = false } = {}) {
  const llmObj = llmResponseText ? extractJsonObject(llmResponseText) : null;
  const charName = String(name || llmObj?.name || parsed.nameHint || '未命名角色').trim();

  let card = blankCard(charName);
  const llmFields = isPlainObject(llmObj?.fields) ? llmObj.fields : (llmObj ?? {});

  for (const fk of ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes']) {
    const picked = (typeof llmFields[fk] === 'string' && llmFields[fk].trim())
      ? llmFields[fk].trim()
      : String(parsed.fields?.[fk] ?? '').trim();
    if (picked) card.data[fk] = picked;
  }

  const tags = [
    ...(Array.isArray(parsed.fields?.tags) ? parsed.fields.tags : []),
    ...(Array.isArray(llmObj?.tags) ? llmObj.tags : []),
  ].map((s) => String(s).trim()).filter(Boolean);
  card.data.tags = [...new Set(tags)];
  card.data.alternate_greetings = [...new Set((parsed.alternateGreetings ?? []).filter(Boolean))];

  // 合并 12 段：LLM 补充骨架，确定性抓包到的权威字段优先不丢失
  const mergedSections = {};
  if (isPlainObject(llmObj?.sections)) {
    for (const [k, v] of Object.entries(llmObj.sections)) {
      if (isPlainObject(v)) mergedSections[k] = { ...v };
    }
  }
  for (const [k, v] of Object.entries(parsed.sections ?? {})) {
    if (!isPlainObject(v)) continue;
    mergedSections[k] = { ...(mergedSections[k] ?? {}) };
    for (const [fk, fv] of Object.entries(v)) {
      if (String(fv ?? '').trim()) mergedSections[k][fk] = String(fv).trim();
    }
  }
  if (Object.keys(mergedSections).length) card = writeSections(card, mergedSections);

  // 合并世界书条目（去重）
  const combinedLores = [
    ...(parsed.lorebookEntries ?? []),
    ...(Array.isArray(llmObj?.lorebook) ? llmObj.lorebook : []),
  ];
  if (combinedLores.length) card = writeCharacterBook(card, combinedLores);

  // 若对话记录带出状态轨迹，顺手挂上兼容的状态栏模板
  if (parsed.stateVars?.length) {
    card = writeWidget(card, {
      template: DEFAULT_WIDGET_TEMPLATE,
      stateVars: parsed.stateVars,
      labels: { txt_time: '时刻', txt_aff: '关系', txt_memo: '心迹' },
    });
  }

  const normalized = normalizeCard(card, { defaultName: charName }).card;
  const check = validateCard(normalized);
  return {
    sourceFormat: parsed.sourceFormat,
    card: normalized,
    check,
    loreCount: normalized.data.character_book?.entries?.length ?? 0,
    greetingCount: normalized.data.alternate_greetings?.length ?? 0,
    stateTrajectory: parsed.stateTrajectory ?? [],
    stateVars: parsed.stateVars ?? [],
    transcriptCount: parsed.transcript?.length ?? 0,
    usedLlm: usedLlm && !!llmObj,
    warnings: [...(parsed.warnings ?? []), ...(usedLlm && !llmObj ? ['LLM 返回不是合法 JSON，已回退到结构化直抽结果'] : [])],
  };
}
