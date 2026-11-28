// 提卡 / 归纳引擎（需求 1）：从其它平台公开接口、调试 JSON、聊天记录或设定文本归纳出本地 V3 卡。
//
// 支持自动识别并解析八种输入源：
//   1. caveduck-debug     Caveduck /api/chat/debug 或 chat-session / 导出 JSON
//                         （含 prompts.{world_scenario,char_persona,secrets,user_note} + rag.{lores,examples}）
//   2. caveduck-public    Caveduck 公开接口 GET /api/character/<uuid> JSON
//                         （details / details_translated / prologues / creator_widget_*）
//   3. eden-work          Eden Chat 公开作品 GET /api/works/<uuid>（+ 可选 jsx-components）
//   4. eden-chat          Eden Chat 对话导出（messages + conversation / work / userNoteGroups）
//   5. sillytavern-jsonl  SillyTavern .jsonl 对话记录（每行一条 JSON，含 swipes / state 轨迹）
//   6. dzmm-doc           DZMM 分层设定文档体（姓名/身份标签/外貌特征/性格核心/... + 同卡附属 NPC）
//   7. dzmm-chat          DZMM chat.getMessages / tRPC 对话导出 JSON（chunks / chunkInfos）
//   8. raw-text           普通对话文本 / 散文设定片段（按「用户/角色」拆轮后交模型归纳）
//
// 纯逻辑模块：不碰数据库与网络；需要 LLM 时只产出 buildDeriveMessages() 并吃 assembleDerivedCard()。
import { blankCard, normalizeCard, validateCard } from './card.js';
import { writeSections, writeWidget } from './sections.js';
import { writeCharacterBook } from './lorebook.js';
import { splitState } from './state.js';
import { extractJsonObject, isPlainObject } from './json.js';
import { DEFAULT_WIDGET_TEMPLATE } from './presets.js';
import { extractCaveduckMedia } from './mediaAssets.js';

export const SOURCE_FORMATS = /** @type {const} */ ([
  'caveduck-debug', 'caveduck-public', 'eden-work', 'eden-chat',
  'sillytavern-jsonl', 'dzmm-doc', 'dzmm-chat', 'raw-text',
]);

// ---- 通用 HTML / 文本清理 --------------------------------------------------

export function htmlToText(s) {
  if (!s) return '';
  return String(s)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|details|summary|li|tr|section|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '· ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pickLocaleMap(translated = {}, preferred = ['zh-hans', 'zh-cn', 'zh', 'en']) {
  if (!isPlainObject(translated)) return { locale: '', data: null };
  const keys = Object.keys(translated);
  for (const want of preferred) {
    const exact = keys.find((k) => k.toLowerCase() === want);
    if (exact && isPlainObject(translated[exact])) return { locale: exact, data: translated[exact] };
    const prefix = keys.find((k) => k.toLowerCase().startsWith(want.slice(0, 2)));
    if (prefix && isPlainObject(translated[prefix])) return { locale: prefix, data: translated[prefix] };
  }
  return keys.length && isPlainObject(translated[keys[0]])
    ? { locale: keys[0], data: translated[keys[0]] }
    : { locale: '', data: null };
}

// ---- Eden JSX 组件签名解析（纯静态，不执行代码） --------------------------

function splitTopLevelArgs(raw = '') {
  const parts = [];
  let depth = 0;
  let inStr = null;
  let esc = false;
  let cur = '';
  for (const ch of String(raw)) {
    if (inStr) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      cur += ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** 从 /api/works/<uuid>/jsx-components 的 items 提取组件签名与示例标签。 */
export function parseEdenJsxComponents(items = []) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? '').trim();
    const compiled = String(item.compiled ?? '');
    if (!name && !compiled) continue;

    // 匹配 compiled JS 里的 `function Name({ prop = default, ... })`
    const escName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fnRe = name
      ? new RegExp(`function\\s+${escName}\\s*\\(\\s*\\{([\\s\\S]*?)\\}\\s*(?:=|\\))`)
      : /function\s+([A-Z][A-Za-z0-9_]*)\s*\(\s*\{([\s\S]*?)\}\s*(?:=|\))/;
    const m = fnRe.exec(compiled);
    const destruct = name ? (m?.[1] ?? '') : (m?.[2] ?? '');
    const resolvedName = name || m?.[1] || 'Component';

    const props = [];
    for (const seg of splitTopLevelArgs(destruct)) {
      const eq = seg.indexOf('=');
      const rawKey = (eq >= 0 ? seg.slice(0, eq) : seg).replace(/^\.\.\./, '').split(':')[0].trim();
      if (!rawKey || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawKey)) continue;
      const def = eq >= 0 ? seg.slice(eq + 1).trim() : '';
      props.push({ name: rawKey, defaultLiteral: def || '""' });
    }

    const sampleAttrs = props.slice(0, 6).map((p) => {
      const d = p.defaultLiteral;
      if (d.startsWith('"') || d.startsWith("'")) return `${p.name}=${JSON.stringify(d.slice(1, -1))}`;
      return `${p.name}={${d}}`;
    }).join(' ');
    const triggerMode = String(item.trigger_mode ?? 'always').toLowerCase();
    const triggerKeywords = Array.isArray(item.trigger_commands) ? item.trigger_commands : [];

    out.push({
      id: item.id ?? null,
      name: resolvedName,
      triggerMode,
      triggerKeywords,
      props,
      exampleTag: sampleAttrs ? `<${resolvedName} ${sampleAttrs} />` : `<${resolvedName} />`,
    });
  }
  return out;
}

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

function unwrapDzmmPayload(input) {
  if (Array.isArray(input) && input.length && isPlainObject(input[0]?.result?.data?.json)) {
    return input[0].result.data.json;
  }
  if (isPlainObject(input?.result?.data?.json)) return input.result.data.json;
  return input;
}

export function detectSourceFormat(input, filename = '') {
  if (isPlainObject(input)) {
    const dz = unwrapDzmmPayload(input);
    if (Array.isArray(dz?.chunks) || Array.isArray(dz?.chunkInfos)) return 'dzmm-chat';
    if (input.prompts || input.rag || input.chat_session || input.char_persona || input.world_scenario) {
      return 'caveduck-debug';
    }
    if ((input.details || input.details_translated) && (Array.isArray(input.prologues) || input.has_creator_widget !== undefined)) {
      return 'caveduck-public';
    }
    if (
      Array.isArray(input.start_scenarios)
      || input.work_type !== undefined
      || (isPlainObject(input.work) && Array.isArray(input.work.start_scenarios))
      || (isPlainObject(input.work) && Array.isArray(input.jsxComponents) && !Array.isArray(input.messages))
    ) {
      return 'eden-work';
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
    if (input.length && isPlainObject(input[0]?.result?.data?.json) && (
      Array.isArray(input[0].result.data.json.chunks) || Array.isArray(input[0].result.data.json.chunkInfos)
    )) {
      return 'dzmm-chat';
    }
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

function buildWidgetFromCaveduckPrologue(pl = {}) {
  const d = isPlainObject(pl?.details) ? pl.details : {};
  const template = String(d.creator_widget_template ?? '').trim();
  if (!template) return null;

  const placeholders = [...new Set([...template.matchAll(/\{\{([A-Za-z_0-9]+)\}\}/g)].map((m) => m[1]))];
  const entryNames = Array.isArray(d.creator_widget_entry_names) ? d.creator_widget_entry_names.map(String) : [];
  const idEntries = entryNames.filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  const stateVars = (idEntries.length ? [...new Set([...placeholders, ...idEntries])] : placeholders)
    .filter((k) => k && !k.startsWith('txt_'));

  const labels = {};
  for (const src of [d.creator_widget_labels, d.creator_widget_entry_labels]) {
    if (!isPlainObject(src)) continue;
    for (const [k, v] of Object.entries(src)) {
      if (k.startsWith('txt_') && v != null) labels[k] = String(v);
    }
  }
  const entryLabels = isPlainObject(d.creator_widget_entry_labels) ? d.creator_widget_entry_labels : {};
  const varDoc = {};
  stateVars.forEach((v, idx) => {
    if (entryLabels[v]) varDoc[v] = String(entryLabels[v]);
    else if (!idEntries.length && entryNames[idx] && entryNames[idx] !== v) varDoc[v] = String(entryNames[idx]);
    else if (v === 'DATE') varDoc[v] = '当前日期';
    else if (v === 'TIME') varDoc[v] = '当前时刻 HH:MM（只进不退）';
    else if (v === 'MEMO' || v === 'MEMO_A') varDoc[v] = '当前重要备忘或心迹（≤30字）';
    else if (v.startsWith('AFF_')) varDoc[v] = '0-100 好感度整数，单轮变化不超过 5';
    else if (v.startsWith('REL_')) varDoc[v] = '当前关系标签';
    else if (v.startsWith('EM_')) varDoc[v] = '当前情绪/神态';
  });
  return {
    id: d.creator_widget_id ?? null,
    enabled: pl.has_creator_widget !== false,
    template,
    labels,
    entry_labels: entryLabels,
    stateVars,
    varDoc,
  };
}

function parseCaveduckPublic(raw, { name = '' } = {}) {
  const details = isPlainObject(raw.details) ? raw.details : {};
  const { locale, data: loc } = pickLocaleMap(raw.details_translated);
  const picked = loc || details;

  const charName = String(name || picked.char_name || details.char_name || raw.name || '未命名角色').trim();
  // 译文对象经常给空字符串而不是缺字段，必须用 || 逐字段回退，?? 会把空串当成有效值
  const shortDesc = htmlToText(picked.short_description || picked.short_desc || details.short_description || details.short_desc || '');
  const userDescText = htmlToText(picked.user_desc || details.user_desc || '');
  const longDescText = htmlToText(picked.desc || picked.long_desc || picked.long_description || details.desc || details.long_desc || details.long_description || '');
  const descText = [userDescText, longDescText && longDescText !== userDescText ? longDescText : ''].filter(Boolean).join('\n\n');
  const commentHtml = String(picked.creator_comment || details.creator_comment || '');
  const commentText = htmlToText(commentHtml);

  const prologuesRaw = Array.isArray(raw.prologues)
    ? [...raw.prologues].sort((a, b) => Number(a?.sort_order ?? 0) - Number(b?.sort_order ?? 0))
    : [];

  const greetings = [];
  let firstScenario = '';
  let widget = null;
  for (const pl of prologuesRaw) {
    const pd = isPlainObject(pl?.details) ? pl.details : {};
    const { data: pLoc } = pickLocaleMap(pl?.details_translated, locale ? [locale, 'zh-hans', 'en'] : undefined);
    const pPicked = pLoc || pd;
    if (!firstScenario) {
      firstScenario = htmlToText(pPicked.short_description || pd.short_description || '');
    }
    const content = String(pPicked.first_chat_content || pd.first_chat_content || pPicked.structured_content || '').trim();
    if (content) greetings.push(content);
    if (!widget) widget = buildWidgetFromCaveduckPrologue(pl);
  }

  const tags = Array.isArray(raw.tags) ? raw.tags.map(String).filter(Boolean) : [];
  // 头像优先 poster（静态 webp，比 GIF 轻且不动），没有才退回静态图。
  // 原写法 raw.image_media?.url 是错的：image_media 里只有 files[]，没有 url。
  const media = extractCaveduckMedia(raw);
  const avatarUrl = String(media.cover?.poster?.url || media.cover?.static?.url || '').trim();
  const warnings = [];
  if (raw.world_scenario_uuid) {
    warnings.push(`原卡关联了独立世界场景 UUID：${raw.world_scenario_uuid}（Caveduck 公开接口不含世界正文，可用个人 debug 会话补拉）`);
  }

  // 正文 HTML 原样留一份：详情页渲染时复刻原站图文排版（入库时内嵌图会换成本地路径）
  const rawUserDesc = picked.user_desc || details.user_desc || '';
  const rawLongDesc = picked.desc || picked.long_desc || picked.long_description || details.desc || details.long_desc || details.long_description || '';
  const sourceHtml = {};
  if (typeof rawUserDesc === 'string' && /<[a-z][^>]*>/i.test(rawUserDesc)) sourceHtml.user_desc = rawUserDesc;
  if (typeof rawLongDesc === 'string' && /<[a-z][^>]*>/i.test(rawLongDesc)) sourceHtml.desc = rawLongDesc;

  return {
    sourceFormat: 'caveduck-public',
    nameHint: charName,
    avatarUrl,
    widget,
    extensions: {
      caveduck: {
        uuid: raw.uuid ?? null,
        origin_lang: details.origin_lang ?? null,
        locale: locale || null,
        world_scenario_uuid: raw.world_scenario_uuid ?? null,
        has_dice: !!raw.has_dice,
        num_expressions: Number(raw.num_expressions ?? 0) || 0,
        source: raw.uuid ? `https://caveduck.io/characters/${raw.uuid}` : '',
        media,
        ...(Object.keys(sourceHtml).length ? { source_html: sourceHtml } : {}),
      },
    },
    sections: {
      basic: shortDesc ? { identity: shortDesc.slice(0, 240) } : {},
      publicDesc: shortDesc ? { text: shortDesc } : {},
      ...(descText ? { life: { text: descText.slice(0, 1200) } } : {}),
    },
    fields: {
      name: charName,
      description: descText || shortDesc,
      scenario: firstScenario || shortDesc,
      first_mes: greetings[0] ?? '',
      tags: tags.length ? tags : ['caveduck'],
      creator: String(raw.creator ?? '').trim(),
      creator_notes: commentText || `从 Caveduck 公开接口导入（UUID: ${raw.uuid ?? '-'}）。`,
    },
    alternateGreetings: greetings.slice(1),
    lorebookEntries: [],
    world: null,
    transcript: [],
    stateTrajectory: [],
    stateVars: widget?.stateVars ?? [],
    needsLlm: !descText && greetings.length > 0,
    warnings,
  };
}

// ---- Caveduck 会话里的玩家设定（asker_desc）→ 推荐玩家人设 -----------------

/**
 * 把 asker_desc 的中文分行文本按前缀拆开：
 *   姓名: / 性别: / 年龄: / 职业 / 身份: / 外貌: / 服装: / 性格: / 背景 / 经历: / 习惯 / 偏好:
 * 无前缀的续行归到上一个字段；未知前缀忽略，不抛错。
 */
function splitAskerDesc(text = '') {
  const out = {
    name: '', gender: '', age: '', occupation: '',
    appearance: '', personality: '', origin: '', note: '',
  };
  let lastField = '';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^[-·•*]?\s*([^:：]{1,16})[:：]\s*(.*)$/.exec(line);
    if (m) {
      const key = m[1].replace(/\s+/g, '').replace(/／/g, '/');
      const val = m[2].trim();
      let field = '';
      if (/^(姓名|名字|昵称)$/.test(key)) field = 'name';
      else if (key === '性别') field = 'gender';
      else if (key === '年龄') field = 'age';
      else if (key.startsWith('职业') || key.startsWith('身份')) field = 'occupation';
      else if (key.startsWith('外貌') || key.startsWith('服装') || key.startsWith('穿着')) field = 'appearance';
      else if (key.startsWith('性格')) field = 'personality';
      else if (key.startsWith('背景') || key.startsWith('经历')) field = 'origin';
      else if (key.startsWith('习惯') || key.startsWith('偏好') || key.startsWith('爱好')) field = 'note';
      if (field) {
        out[field] = out[field] ? `${out[field]}\n${val}` : val;
        lastField = field;
      } else {
        lastField = '';
      }
      continue;
    }
    if (lastField) out[lastField] = out[lastField] ? `${out[lastField]}\n${line}` : line;
  }
  return out;
}

function buildSuggestedPersona(askerName = '', askerDesc = '') {
  const parts = splitAskerDesc(askerDesc);
  const descriptionParts = [];
  if (parts.gender) descriptionParts.push(`性别：${parts.gender}`);
  if (parts.age) descriptionParts.push(`年龄：${parts.age}`);
  if (parts.occupation) descriptionParts.push(`职业/身份：${parts.occupation}`);

  return {
    name: String(parts.name || askerName || '').trim(),
    description: descriptionParts.join('；'),
    appearance: parts.appearance,
    personality: parts.personality,
    origin: parts.origin,
    note: parts.note,
  };
}

function parseCaveduckDebug(obj, { name = '' } = {}) {
  const prompts = isPlainObject(obj.prompts) ? obj.prompts : obj;
  const rag = isPlainObject(obj.rag) ? obj.rag : {};
  const charObj = isPlainObject(obj.character) ? obj.character : {};
  const sessionObj = isPlainObject(obj.chat_session) ? obj.chat_session : obj;

  // 个人会话的 params 里有玩家自己填的 asker_name / asker_desc（chat-session 接口原样返回）。
  const params = isPlainObject(sessionObj.params) ? sessionObj.params
    : (isPlainObject(obj.params) ? obj.params : {});
  const askerName = typeof params.asker_name === 'string' ? params.asker_name.trim() : '';
  const askerDesc = typeof params.asker_desc === 'string' ? params.asker_desc.trim() : '';
  const suggestedPersona = buildSuggestedPersona(askerName, askerDesc);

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
      return query ? `${query}\n${answer}` : answer;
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
    suggestedPersona,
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

function parseEdenWork(input, { name = '' } = {}) {
  const work = isPlainObject(input?.work) ? input.work : input;
  const jsxRaw = Array.isArray(input?.jsxComponents) ? input.jsxComponents : [];
  const noteGroups = Array.isArray(input?.userNoteGroups) ? input.userNoteGroups
    : (Array.isArray(input?.notes) ? [{ notes: input.notes }] : []);

  const charName = String(name || work.title || work.main_character_name || '未命名作品').trim();
  const subtitle = String(work.subtitle ?? '').trim();
  const descText = htmlToText(work.description ?? '');
  const creatorComment = htmlToText(work.creator_comment ?? '');

  const scenarios = Array.isArray(work.start_scenarios)
    ? [...work.start_scenarios].sort((a, b) => Number(b?.isDefault ? 1 : 0) - Number(a?.isDefault ? 1 : 0) || Number(a?.elementOrder ?? 0) - Number(b?.elementOrder ?? 0))
    : [];

  const greetings = [];
  let mainScenarioText = '';
  for (const sc of scenarios) {
    if (!sc) continue;
    const parts = [];
    if (sc.title) parts.push(`【${sc.title}】`);
    if (sc.situation) parts.push(String(sc.situation).trim());
    if (sc.subPrompt) parts.push(String(sc.subPrompt).trim());
    if (sc.detailedSettings) parts.push(String(sc.detailedSettings).trim());
    if (sc.dialogue) parts.push(String(sc.dialogue).trim());
    const text = parts.filter(Boolean).join('\n\n').trim();
    if (text) greetings.push(text);
    if (!mainScenarioText) {
      mainScenarioText = [sc.situation, sc.detailedSettings, sc.subPrompt].filter((x) => String(x ?? '').trim()).join('\n\n').trim();
    }
  }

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

  const characters = Array.isArray(work.characters) ? work.characters : [];
  if (characters.length) {
    const castNames = characters.map((c) => c?.character_name || c?.name).filter(Boolean);
    if (characters.length > 1 && castNames.length) {
      lores.push({
        name: `登场角色表（${castNames.length}人）`,
        keys: castNames.slice(0, 30),
        constant: false,
        content: `作品登场角色：${castNames.join('、')}`,
      });
    }
    for (const ch of characters.slice(0, 24)) {
      const cname = String(ch?.character_name || ch?.name || '').trim();
      const cinfo = String(ch?.character_details || ch?.character_description || ch?.character_info || ch?.description || '').trim();
      if (cname && cinfo) {
        lores.push({ name: `角色：${cname}`, keys: [cname], constant: false, content: cinfo });
      }
    }
  }

  const jsxComponents = parseEdenJsxComponents(jsxRaw);
  const jsxNotes = jsxComponents.length
    ? `\n\n[Eden JSX 组件契约 · ${jsxComponents.length} 个]\n`
      + jsxComponents.map((c) => `- ${c.name} (${c.triggerMode}): ${c.exampleTag}`).join('\n')
    : '';

  const tags = [
    ...(Array.isArray(work.tags) ? work.tags : []),
    ...(Array.isArray(work.hashtags) ? work.hashtags : []),
    ...(Array.isArray(work.categories) ? work.categories : []),
  ].map((s) => String(s).trim()).filter(Boolean);

  const recommendedPersonas = Array.isArray(work.recommended_personas)
    ? work.recommended_personas.map((p) => ({
      name: String(p?.name && p.name !== '{{user}}' ? p.name : (p?.nickname || charName + '·玩家')).trim(),
      persona: {
        description: String(p?.description ?? '').trim(),
        age: String(p?.age ?? '').trim(),
        gender: String(p?.gender ?? '').trim(),
      },
    })).filter((p) => p.persona.description)
    : [];

  const warnings = [];
  if (work.lorebook === null && !noteGroups.length) {
    warnings.push('Eden 公开 /api/works/<uuid> 会裁剪原作者 lorebook 与 character_details（仅保留 start_scenarios 与公开结构）；可配合个人聊天记录或 User Notes 补全。');
  }

  return {
    sourceFormat: 'eden-work',
    nameHint: charName,
    avatarUrl: String(work.cover_image_url || work.default_image_url || '').trim(),
    recommendedPersonas,
    jsxComponents,
    extensions: {
      eden: {
        workId: work.id ?? null,
        workType: work.work_type ?? null,
        promptVersion: work.prompt_version ?? null,
        source: work.id ? `https://www.eden-chat.com/works/${work.id}` : '',
        jsxComponents: jsxComponents.map(({ name: n, triggerMode, props, exampleTag }) => ({
          name: n, triggerMode, props, exampleTag,
        })),
      },
    },
    sections: {
      basic: subtitle ? { identity: subtitle } : {},
      publicDesc: descText ? { text: descText } : {},
      ...(mainScenarioText ? { life: { text: mainScenarioText.slice(0, 1500) } } : {}),
    },
    fields: {
      name: charName,
      description: [subtitle, descText].filter(Boolean).join('\n\n'),
      scenario: mainScenarioText,
      first_mes: greetings[0] ?? '',
      tags: tags.length ? [...new Set(tags)] : ['eden'],
      creator: String(work.creator_name || work.creator?.nickname || '').trim(),
      creator_notes: `${creatorComment || '从 Eden Chat 公开作品接口导入。'}${jsxNotes}`.trim(),
    },
    alternateGreetings: greetings.slice(1),
    lorebookEntries: lores,
    world: null,
    transcript: [],
    stateTrajectory: [],
    stateVars: [],
    needsLlm: !descText && !mainScenarioText,
    warnings,
  };
}

function parseEdenChat(obj, { name = '' } = {}) {
  const arr = Array.isArray(obj) ? obj : (Array.isArray(obj?.messages) ? obj.messages : []);
  const conv = isPlainObject(obj?.conversation) ? obj.conversation : {};
  const work = isPlainObject(obj?.work)
    ? obj.work
    : (isPlainObject(conv.works) ? conv.works : (isPlainObject(obj?.character) ? obj.character : {}));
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
  if (String(conv.user_note ?? '').trim()) {
    lores.push({ name: '会话用户笔记', keys: [], constant: true, content: String(conv.user_note).trim() });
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
  const desc = htmlToText(work.description ?? work.summary ?? conv.description ?? '');
  const ltm = String(conv.long_term_memory ?? '').trim();
  const { trajectory, stateVars } = collectStateTrajectory(transcript);

  return {
    sourceFormat: 'eden-chat',
    nameHint: charName,
    sections: {
      ...(desc ? { basic: { identity: desc.slice(0, 120) } } : {}),
      ...(ltm ? { backstory: { text: `长期记忆摘要：\n${ltm}` } } : {}),
    },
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

function parseDzmmChat(raw, { name = '' } = {}) {
  const payload = unwrapDzmmPayload(raw);
  const chunks = Array.isArray(payload?.chunks) ? payload.chunks
    : (Array.isArray(payload?.messages) ? payload.messages : []);
  const transcript = [];
  for (const ch of chunks) {
    if (!ch) continue;
    if (Array.isArray(ch.messages)) {
      for (const m of ch.messages) {
        const isUser = m?.role === 'user' || m?.sender === 'user' || m?.isUser === true;
        const text = String(m?.content ?? m?.text ?? m?.body ?? '').trim();
        if (text) transcript.push({ role: isUser ? 'user' : 'assistant', speaker: isUser ? '你' : (name || '角色'), text });
      }
    } else {
      const isUser = ch?.role === 'user' || ch?.sender === 'user' || ch?.isUser === true;
      const text = String(ch?.content ?? ch?.text ?? ch?.body ?? '').trim();
      if (text) transcript.push({ role: isUser ? 'user' : 'assistant', speaker: isUser ? '你' : (ch?.characterName || name || '角色'), text });
    }
  }
  const charName = String(name || payload?.characterName || payload?.cardName || payload?.title || '未命名角色').trim();
  const { trajectory, stateVars } = collectStateTrajectory(transcript);
  return {
    sourceFormat: 'dzmm-chat',
    nameHint: charName,
    sections: {},
    fields: {
      name: charName,
      description: '',
      scenario: '',
      first_mes: transcript.find((t) => t.role === 'assistant')?.text ?? '',
      tags: ['dzmm-derive'],
      creator_notes: `从 DZMM chat.getMessages 记录（${transcript.length} 轮）归纳导入。`,
    },
    alternateGreetings: [],
    lorebookEntries: [],
    world: null,
    transcript,
    stateTrajectory: trajectory,
    stateVars,
    needsLlm: transcript.length > 0,
    warnings: transcript.length ? [] : ['DZMM 导出里没有可读对话轮次'],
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
    const npcBody = chunks[i]?.trim();
    if (!npcBody) continue;
    const npc = parseDzmmBlock(npcBody);
    const npcName = npc['姓名'] || `附属人物${i}`;
    lores.push({
      name: `附属人物：${npcName}`,
      keys: [npcName],
      constant: false,
      content: npcBody,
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
  if (fmt === 'caveduck-public') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseCaveduckPublic(obj, { name });
  }
  if (fmt === 'caveduck-debug') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseCaveduckDebug(obj, { name });
  }
  if (fmt === 'eden-work') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseEdenWork(obj, { name });
  }
  if (fmt === 'eden-chat') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseEdenChat(obj, { name });
  }
  if (fmt === 'dzmm-chat') {
    const obj = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
    return parseDzmmChat(obj, { name });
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

  for (const fk of ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator', 'creator_notes']) {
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

  // 保留来源平台扩展元信息（如 Caveduck / Eden workId / jsxComponents）
  if (isPlainObject(parsed.extensions)) {
    card.data.extensions = {
      ...(card.data.extensions ?? {}),
      ...structuredClone(parsed.extensions),
    };
  }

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

  // 优先挂接原站抓到的真实状态栏规格；没有的话若观察到状态轨迹再挂通用模板
  if (parsed.widget?.template) {
    card = writeWidget(card, {
      template: parsed.widget.template,
      stateVars: parsed.widget.stateVars,
      labels: parsed.widget.labels,
      varDoc: parsed.widget.varDoc,
      enabled: parsed.widget.enabled !== false,
    });
  } else if (parsed.stateVars?.length) {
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
    avatarUrl: parsed.avatarUrl ?? '',
    recommendedPersonas: parsed.recommendedPersonas ?? [],
    jsxComponents: parsed.jsxComponents ?? [],
    usedLlm: usedLlm && !!llmObj,
    warnings: [...(parsed.warnings ?? []), ...(usedLlm && !llmObj ? ['LLM 返回不是合法 JSON，已回退到结构化直抽结果'] : [])],
  };
}
