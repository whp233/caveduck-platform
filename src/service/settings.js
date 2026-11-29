// 全局设置：一个 JSON 文件，外加环境变量补空缺。
//
// 为什么不用数据库表：设置是「人改的东西」，不是业务数据；放文件里能直接手改、能备份、
// 也天然被 .gitignore 挡住（里面有 api key）。
//
// 取值优先级（这一点曾经踩过坑，写死在这里）：
//
//   默认值  <  演示模式（--fake）  <  设置文件  <  环境变量（只填空缺）
//
// 关键规则：**用户存进文件的值永远赢过环境变量**。早期版本让环境变量无条件覆盖文件，
// 结果 `npm run start:fake` 留下的 CAVEDUCK_PROVIDER=fake 会把界面上刚保存的 openai
// 悄悄压回去 —— 表现就是「明明填了 key，回话的还是本地假模型」。
// 需要环境变量强行压过文件时，显式给 CAVEDUCK_ENV_FORCE=1。
import fs from 'node:fs';
import path from 'node:path';

import { PROVIDERS } from '../providers/index.js';
import { DEFAULT_KNOBS, normalizeKnobs } from '../core/knobs.js';
import { normalizeRegexRules } from '../core/regex.js';

export const DEFAULT_SETTINGS = {
  provider: 'openai',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  temperature: 1.0,
  maxTokens: 16384,
  budget: 12000,
  tokenFactor: 1,
  apiKey: '',
  historyLimit: 24,
  retrieval: true,
  retrievalLimit: 3,
  stateProtocol: '',
  // 自定义请求头：给 OpenCode / OpenRouter 一类需要额外头的网关用
  headers: {},
  // 记忆压缩（M4）
  memory: true,
  memoryThreshold: 24,      // 未压缩条数达到该值自动压缩
  memoryKeepRecent: 8,      // 最近多少条保留原文
  summaryMaxChars: 600,     // 摘要长度上限
  // 会话三旋钮（M8，对齐 Caveduck）
  ...DEFAULT_KNOBS,
  // 世界书注入位置（M9，对齐 Eden v1-cache-history-window-anchor*-lorebook-tail）
  lorebookPosition: 'before_char',
  // 双区段 KV-Cache 友好提示词管线：auto 时将动态世界书与召回后移到历史尾部，最大化前缀缓存命中
  promptCacheMode: 'off',
  // 辅助任务小模型路由（记忆摘要压缩 / 状态栏补抽）：留空自动复用主对话模型
  auxModel: '',
  auxProvider: '',
  auxBaseUrl: '',
  auxApiKey: '',
  // 向量记忆（M11）：独立于聊天模型的 embedding 接口
  embedding: false,
  embeddingModel: 'qwen3-embedding-8b',
  embeddingBaseUrl: '',
  embeddingApiKey: '',
  embeddingBatch: 16,
  embeddingTimeoutMs: 20_000,
  // 决策模型（M11）：System One 协议；mode=chat 时用聊天模型判 JSON
  decision: false,
  decisionModel: '',
  decisionBaseUrl: '',
  decisionMode: 'systemone',
  decisionApiKey: '',
  decisionTimeoutMs: 12_000,
  // 正则改写（M13）：卡级 extensions.regex_scripts 之外，再加一套全局规则
  regexRules: [],
  // M15：对话预设 / 导演层 / 失败重试 / 群聊选人提示
  promptPresetId: '',
  directorEnabled: false,
  directorPacing: 'balanced',
  directorModel: '',
  groupSelectPrompt: '',
  retryOnFailure: true,
  // M15：多模态视觉 / 生图 / 翻译 / TTS / 工具与 MCP
  visionMode: 'auto',
  imageEnabled: false,
  imageProvider: 'fake',
  imageBaseUrl: '',
  imageApiKey: '',
  imageModel: 'gpt-image-1',
  imageSize: '1024x1024',
  imageInjectTemplate: '[场景插画：{{prompt}}]',
  translateEnabled: true,
  translateTargetLang: 'zh-CN',
  translateProvider: '',
  translateBaseUrl: '',
  translateApiKey: '',
  translateModel: '',
  translatePrompt: '',
  ttsProvider: 'browser',
  ttsBaseUrl: '',
  ttsApiKey: '',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
  ttsSpeed: 1.0,
  ttsAutoPlay: false,
  ttsBackgroundPlay: false,
  ttsReadMode: 'all',
  ttsSkipCode: true,
  ttsSkipTags: true,
  toolsEnabled: false,
  toolsAllowWeb: false,
  tavilyApiKey: '',
  mcpServerEnabled: false,
};

const ENV_KEYS = {
  apiKey: ['CAVEDUCK_API_KEY', 'DEEPSEEK_API_KEY'],
  baseUrl: ['CAVEDUCK_BASE_URL'],
  model: ['CAVEDUCK_MODEL'],
  provider: ['CAVEDUCK_PROVIDER'],
  headers: ['CAVEDUCK_HEADERS'],
};

// 记在返回对象上（不可枚举，JSON.stringify / 展开都不会带上）
const META = Symbol('caveduck.settings.meta');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SettingsError';
    this.status = 400;
  }
}

// ---- 请求头 ---------------------------------------------------------------
// RFC 9110 的 token 字符集；值只留可见 ASCII + 制表位。
// 为什么不放行 U+0100+：fetch 的 Headers 只接受 ByteString，全角字符会让请求在
// 「拼 header」这一步抛 TypeError —— 配置先存进文件、发消息时才炸，排查成本很高。
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HEADER_VALUE_RE = /^[\t\x20-\x7e]*$/;
const MAX_HEADERS = 40;
const MAX_VALUE_LEN = 2048;
// 这几个由运行时自己算，覆盖了会直接把请求写坏
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'expect']);

/** 把 "Key: Value" 多行文本或对象统一成 { key: value }。名字统一小写。 */
export function normalizeHeaders(input) {
  if (input == null) return {};
  if (typeof input === 'string') {
    const out = {};
    for (const rawLine of input.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf(':');
      if (i <= 0) throw new SettingsError(`请求头格式不对（要 Key: Value）：${line.slice(0, 60)}`);
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return normalizeHeaders(out);
  }
  if (typeof input !== 'object' || Array.isArray(input)) throw new SettingsError('请求头要是一个对象或 "Key: Value" 文本');

  const out = {};
  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = String(rawKey ?? '').trim().toLowerCase();
    const value = String(rawVal ?? '').trim();
    if (!key) continue;
    if (!value) continue;
    if (!HEADER_NAME_RE.test(key)) throw new SettingsError(`请求头名字不合法：${rawKey}`);
    if (FORBIDDEN_HEADERS.has(key)) throw new SettingsError(`请求头 ${key} 由运行时管理，不能自定义`);
    if (!HEADER_VALUE_RE.test(value)) {
      throw new SettingsError(`请求头 ${key} 的值只能是 ASCII（中文/全角字符会让 fetch 直接报错）`);
    }
    if (value.length > MAX_VALUE_LEN) throw new SettingsError(`请求头 ${key} 的值太长`);
    if (Object.keys(out).length >= MAX_HEADERS) throw new SettingsError(`请求头最多 ${MAX_HEADERS} 个`);
    out[key] = value;
  }
  return out;
}

/** 请求头是否已经带上了鉴权（此时 apiKey 可以留空）。 */
export function hasHeaderAuth(headers = {}) {
  return Object.keys(headers).some((k) => ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key'].includes(k.toLowerCase()));
}

// ---- 读写 -----------------------------------------------------------------
export function normalizeSettingsPatch(patch = {}) {
  const out = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  if (patch.provider !== undefined) {
    const id = String(patch.provider).trim();
    if (id && !PROVIDERS[id]) throw new SettingsError(`未知 provider：${id}（支持：${Object.keys(PROVIDERS).join(' / ')}）`);
    out.provider = id;
  }
  if (patch.baseUrl !== undefined) out.baseUrl = String(patch.baseUrl).trim();
  if (patch.model !== undefined) out.model = String(patch.model).trim();
  if (patch.apiKey !== undefined) out.apiKey = String(patch.apiKey).trim();
  if (patch.temperature !== undefined) out.temperature = clamp(Number(patch.temperature) || 0, 0, 2);
  if (patch.maxTokens !== undefined) out.maxTokens = Math.round(clamp(Number(patch.maxTokens) || 0, 64, 131072));
  if (patch.budget !== undefined) out.budget = Math.round(clamp(Number(patch.budget) || 0, 1000, 200000));
  if (patch.tokenFactor !== undefined) out.tokenFactor = clamp(Number(patch.tokenFactor) || 1, 0.5, 3);
  if (patch.historyLimit !== undefined) out.historyLimit = Math.round(clamp(Number(patch.historyLimit) || 0, 2, 200));
  if (patch.retrieval !== undefined) out.retrieval = !!patch.retrieval;
  if (patch.retrievalLimit !== undefined) out.retrievalLimit = Math.round(clamp(Number(patch.retrievalLimit) || 0, 0, 20));
  if (patch.stateProtocol !== undefined) out.stateProtocol = String(patch.stateProtocol);
  if (patch.headers !== undefined) out.headers = normalizeHeaders(patch.headers);
  if (patch.memory !== undefined) out.memory = !!patch.memory;
  if (patch.memoryThreshold !== undefined) out.memoryThreshold = Math.round(clamp(Number(patch.memoryThreshold) || 0, 6, 500));
  if (patch.memoryKeepRecent !== undefined) out.memoryKeepRecent = Math.round(clamp(Number(patch.memoryKeepRecent) || 0, 2, 40));
  if (patch.summaryMaxChars !== undefined) out.summaryMaxChars = Math.round(clamp(Number(patch.summaryMaxChars) || 0, 200, 2000));
  if (patch.lorebookPosition !== undefined) {
    const rawPos = String(patch.lorebookPosition).trim().toLowerCase();
    const pos = (rawPos === 'tail' || rawPos === 'after_history') ? 'after_history'
      : (rawPos === 'default' || rawPos === 'before_char' || rawPos === '') ? 'before_char'
      : null;
    if (!pos) throw new SettingsError(`lorebookPosition 不支持 ${patch.lorebookPosition}（可选：before_char / after_history）`);
    out.lorebookPosition = pos;
  }
  if (patch.promptCacheMode !== undefined) {
    const mode = String(patch.promptCacheMode).trim().toLowerCase();
    if (!['off', 'auto'].includes(mode)) {
      throw new SettingsError(`promptCacheMode 不支持 ${patch.promptCacheMode}（可选：off / auto）`);
    }
    out.promptCacheMode = mode;
  }
  if (patch.auxProvider !== undefined) {
    const id = String(patch.auxProvider).trim();
    if (id && !PROVIDERS[id]) throw new SettingsError(`未知 auxProvider：${id}（支持：${Object.keys(PROVIDERS).join(' / ')}）`);
    out.auxProvider = id;
  }
  if (patch.auxModel !== undefined) out.auxModel = String(patch.auxModel).trim();
  if (patch.auxBaseUrl !== undefined) out.auxBaseUrl = String(patch.auxBaseUrl).trim();
  if (patch.auxApiKey !== undefined) out.auxApiKey = String(patch.auxApiKey).trim();
  // ---- M11：向量记忆 ----
  if (patch.embedding !== undefined) out.embedding = !!patch.embedding;
  if (patch.embeddingModel !== undefined) out.embeddingModel = String(patch.embeddingModel).trim();
  if (patch.embeddingBaseUrl !== undefined) out.embeddingBaseUrl = String(patch.embeddingBaseUrl).trim();
  if (patch.embeddingApiKey !== undefined) out.embeddingApiKey = String(patch.embeddingApiKey).trim();
  if (patch.embeddingBatch !== undefined) out.embeddingBatch = Math.round(clamp(Number(patch.embeddingBatch) || 16, 1, 64));
  if (patch.embeddingTimeoutMs !== undefined) out.embeddingTimeoutMs = Math.round(clamp(Number(patch.embeddingTimeoutMs) || 20_000, 1000, 120_000));
  // ---- M11：决策模型 ----
  if (patch.decision !== undefined) out.decision = !!patch.decision;
  if (patch.decisionModel !== undefined) out.decisionModel = String(patch.decisionModel).trim();
  if (patch.decisionBaseUrl !== undefined) out.decisionBaseUrl = String(patch.decisionBaseUrl).trim();
  if (patch.decisionMode !== undefined) {
    const mode = String(patch.decisionMode).trim().toLowerCase();
    if (!['systemone', 'chat', 'off'].includes(mode)) {
      throw new SettingsError(`decisionMode 不支持 ${patch.decisionMode}（可选：systemone / chat / off）`);
    }
    out.decisionMode = mode;
  }
  if (patch.decisionApiKey !== undefined) out.decisionApiKey = String(patch.decisionApiKey).trim();
  if (patch.decisionTimeoutMs !== undefined) out.decisionTimeoutMs = Math.round(clamp(Number(patch.decisionTimeoutMs) || 12_000, 1000, 120_000));
  // ---- M13：正则改写 ----
  if (patch.regexRules !== undefined) out.regexRules = normalizeRegexRules(patch.regexRules);
  // ---- M15：预设 / 导演 / 重试 / 视觉 / 生图 / 翻译 / TTS / 工具 ----
  if (patch.promptPresetId !== undefined) out.promptPresetId = String(patch.promptPresetId ?? '').trim();
  if (patch.directorEnabled !== undefined) out.directorEnabled = !!patch.directorEnabled;
  if (patch.directorPacing !== undefined) {
    const p = String(patch.directorPacing).trim().toLowerCase();
    out.directorPacing = ['hold', 'balanced', 'push'].includes(p) ? p : 'balanced';
  }
  if (patch.directorModel !== undefined) out.directorModel = String(patch.directorModel ?? '').trim();
  if (patch.groupSelectPrompt !== undefined) out.groupSelectPrompt = String(patch.groupSelectPrompt ?? '');
  if (patch.retryOnFailure !== undefined) out.retryOnFailure = !!patch.retryOnFailure;

  if (patch.visionMode !== undefined) {
    const v = String(patch.visionMode).trim().toLowerCase();
    out.visionMode = ['auto', 'native', 'caption'].includes(v) ? v : 'auto';
  }
  if (patch.imageEnabled !== undefined) out.imageEnabled = !!patch.imageEnabled;
  if (patch.imageProvider !== undefined) {
    const ip = String(patch.imageProvider).trim().toLowerCase();
    out.imageProvider = ['openai', 'fake'].includes(ip) ? ip : 'fake';
  }
  if (patch.imageBaseUrl !== undefined) out.imageBaseUrl = String(patch.imageBaseUrl ?? '').trim();
  if (patch.imageApiKey !== undefined) out.imageApiKey = String(patch.imageApiKey ?? '').trim();
  if (patch.imageModel !== undefined) out.imageModel = String(patch.imageModel ?? '').trim();
  if (patch.imageSize !== undefined) out.imageSize = String(patch.imageSize ?? '1024x1024').trim() || '1024x1024';
  if (patch.imageInjectTemplate !== undefined) out.imageInjectTemplate = String(patch.imageInjectTemplate ?? '');

  if (patch.translateEnabled !== undefined) out.translateEnabled = !!patch.translateEnabled;
  if (patch.translateTargetLang !== undefined) out.translateTargetLang = String(patch.translateTargetLang ?? 'zh-CN').trim() || 'zh-CN';
  if (patch.translateProvider !== undefined) {
    const tp = String(patch.translateProvider ?? '').trim();
    if (tp && !PROVIDERS[tp]) throw new SettingsError(`未知 translateProvider：${tp}`);
    out.translateProvider = tp;
  }
  if (patch.translateBaseUrl !== undefined) out.translateBaseUrl = String(patch.translateBaseUrl ?? '').trim();
  if (patch.translateApiKey !== undefined) out.translateApiKey = String(patch.translateApiKey ?? '').trim();
  if (patch.translateModel !== undefined) out.translateModel = String(patch.translateModel ?? '').trim();
  if (patch.translatePrompt !== undefined) out.translatePrompt = String(patch.translatePrompt ?? '');

  if (patch.ttsProvider !== undefined) {
    const tp = String(patch.ttsProvider).trim().toLowerCase();
    out.ttsProvider = ['browser', 'openai', 'custom', 'fake'].includes(tp) ? tp : 'browser';
  }
  if (patch.ttsBaseUrl !== undefined) out.ttsBaseUrl = String(patch.ttsBaseUrl ?? '').trim();
  if (patch.ttsApiKey !== undefined) out.ttsApiKey = String(patch.ttsApiKey ?? '').trim();
  if (patch.ttsModel !== undefined) out.ttsModel = String(patch.ttsModel ?? '').trim();
  if (patch.ttsVoice !== undefined) out.ttsVoice = String(patch.ttsVoice ?? '').trim();
  if (patch.ttsSpeed !== undefined) out.ttsSpeed = clamp(Number(patch.ttsSpeed) || 1, 0.25, 4);
  if (patch.ttsAutoPlay !== undefined) out.ttsAutoPlay = !!patch.ttsAutoPlay;
  if (patch.ttsBackgroundPlay !== undefined) out.ttsBackgroundPlay = !!patch.ttsBackgroundPlay;
  if (patch.ttsReadMode !== undefined) {
    const rm = String(patch.ttsReadMode).trim().toLowerCase();
    out.ttsReadMode = rm === 'quotes' ? 'quotes' : 'all';
  }
  if (patch.ttsSkipCode !== undefined) out.ttsSkipCode = !!patch.ttsSkipCode;
  if (patch.ttsSkipTags !== undefined) out.ttsSkipTags = !!patch.ttsSkipTags;

  if (patch.toolsEnabled !== undefined) out.toolsEnabled = !!patch.toolsEnabled;
  if (patch.toolsAllowWeb !== undefined) out.toolsAllowWeb = !!patch.toolsAllowWeb;
  if (patch.tavilyApiKey !== undefined) out.tavilyApiKey = String(patch.tavilyApiKey ?? '').trim();
  if (patch.mcpServerEnabled !== undefined) out.mcpServerEnabled = !!patch.mcpServerEnabled;

  Object.assign(out, normalizeKnobs(patch, { onError: (msg) => { throw new SettingsError(msg); } }));
  return out;
}

function attachMeta(values, meta) {
  Object.defineProperty(values, META, { value: meta, enumerable: false, configurable: true, writable: true });
  return values;
}

export function settingSources(s) {
  return { ...(s?.[META]?.sources ?? {}) };
}
export function settingNotes(s) {
  return [...(s?.[META]?.notes ?? [])];
}
export function settingExplicit(s) {
  return new Set(s?.[META]?.explicit ?? []);
}

export function settingsPath(dataDir) {
  return path.join(dataDir, 'settings.json');
}

/**
 * 读设置。
 * @param {{dataDir:string, demo?:boolean}} opts demo=true 等于「这台机器上什么 key 都没配时，
 *        默认用内置假模型」，但文件里存过的值照样赢。
 */
export function loadSettings({ dataDir, demo = false } = {}) {
  const file = settingsPath(dataDir);
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* 没配过 / 坏文件都按「没写过」处理 */ }
  const stored = normalizeSettingsPatch(raw);
  const explicit = new Set(Object.keys(stored));

  const sources = {};
  const values = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) sources[k] = 'default';

  if (demo && !explicit.has('provider')) {
    values.provider = 'fake';
    values.model = 'fake-echo';
    sources.provider = 'demo';
    sources.model = 'demo';
  }

  for (const [k, v] of Object.entries(stored)) {
    values[k] = v;
    sources[k] = 'file';
  }
  // 文件里存了空请求头 = 显式清空，别让它退回默认值
  if (explicit.has('headers')) values.headers = stored.headers ?? {};

  return attachMeta(values, { sources, explicit, notes: demo && !explicit.has('provider')
    ? ['演示模式（--fake）：这台机器上没存过 provider，先用内置假模型跑界面。']
    : [] });
}

export function saveSettings({ dataDir, demo = false }, patch = {}) {
  // 注意：基底**不带** demo 层。演示模式只影响「读」，一旦把 fake 写进文件，
  // 下次正常启动就永远走假模型，而且界面上看不出是演示模式留下的。
  const cur = loadSettings({ dataDir, demo: false });
  const coerced = normalizeSettingsPatch(patch);
  const next = { ...cur, ...coerced };
  const sources = { ...settingSources(cur) };
  const explicit = settingExplicit(cur);
  for (const k of Object.keys(coerced)) {
    sources[k] = 'file';
    explicit.add(k);                              // 存过就算显式，之后环境变量压不动它
  }

  // 稀疏落盘：只写「本来就有的 + 这次改的」。把满屏默认值也写进文件，
  // 会让「没配过 provider 所以走演示模式」这类判断永久失效。
  const persisted = {};
  for (const [k, v] of Object.entries(next)) {
    if (explicit.has(k) || k in coerced) persisted[k] = v;
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${settingsPath(dataDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8');
  fs.renameSync(tmp, settingsPath(dataDir));      // 原子写：断电也不会留下半个文件
  return attachMeta(next, { sources, explicit, notes: settingNotes(cur) });
}

/**
 * 合并一份覆盖项（会话级设置）并保住来源信息。
 *
 * 为什么不能用 `{...a, ...b}`：explicit 与 sources 挂在不可枚举的 Symbol 上，
 * 展开就丢了，`runtimeSettings` 只能退化成「值等于默认值就当没填」——
 * 于是 provider=openai / model=deepseek-chat 这类正好等于默认值的配置会被环境变量悄悄顶掉。
 * 这条曾经把「填了 key 还在走假模型」的 bug 从设置页搬到了真正发请求的那条路上。
 */
export function mergeSettings(base, overrides = {}) {
  const coerced = normalizeSettingsPatch(overrides);
  const out = { ...base, ...coerced };
  const sources = { ...settingSources(base) };
  const explicit = settingExplicit(base);
  for (const k of Object.keys(coerced)) {
    sources[k] = 'chat';
    explicit.add(k);
  }
  return attachMeta(out, { sources, explicit, notes: settingNotes(base) });
}

/** 值算不算「用户给过」：显式写过（哪怕是清空）就算，其次看它是否偏离默认值。 */
function isProvided(loaded, field, explicit) {
  if (explicit.has(field)) return true;
  const v = loaded[field];
  if (v === undefined || v === null) return false;
  if (typeof v === 'string' && v.trim() === '') return false;
  if (Array.isArray(v) && v.length === 0) return false;
  if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) return false;
  return v !== DEFAULT_SETTINGS[field];
}

/**
 * 环境变量补空缺（不覆盖设置文件里存过的值）。
 * @param {object} loaded loadSettings() 的返回值
 * @param {{env?:object}} [opts]
 */
export function runtimeSettings(loaded, { env = process.env } = {}) {
  const out = { ...loaded };
  const sources = settingSources(loaded);
  const explicit = settingExplicit(loaded);
  const force = /^(1|true|yes)$/i.test(String(env.CAVEDUCK_ENV_FORCE ?? ''));
  const notes = settingNotes(loaded);

  for (const [field, keys] of Object.entries(ENV_KEYS)) {
    if (!force && isProvided(loaded, field, explicit)) continue;
    const hit = keys.find((k) => env[k] !== undefined && env[k] !== '');
    if (!hit) continue;
    const value = env[hit];
    if (field === 'headers') {
      try {
        out.headers = normalizeHeaders(JSON.parse(value));
        sources.headers = `env:${hit}`;
      } catch {
        notes.push(`环境变量 ${hit} 不是合法的请求头 JSON，已忽略。`);
      }
      continue;
    }
    out[field] = value;
    sources[field] = `env:${hit}`;
    if (force && explicit.has(field)) notes.push(`${field} 被 ${hit} 强制覆盖（CAVEDUCK_ENV_FORCE=1）。`);
  }

  return attachMeta(out, { sources, explicit, notes });
}

function sameOriginSafe(a, b) {
  if (!a || !b) return true;
  try { return new URL(a).origin === new URL(b).origin; } catch { return String(a).replace(/\/+$/, '') === String(b).replace(/\/+$/, ''); }
}

export function resolveScopedSettings(s = {}, prefix = 'aux') {
  const modelKey = `${prefix}Model`;
  const provKey = `${prefix}Provider`;
  const baseKey = `${prefix}BaseUrl`;
  const apiKey = `${prefix}ApiKey`;
  const pickedModel = String(s[modelKey] ?? '').trim();
  const pickedProv = String(s[provKey] ?? '').trim();
  const pickedBase = String(s[baseKey] ?? '').trim();
  const pickedKey = String(s[apiKey] ?? '').trim();
  if (!pickedModel && !pickedBase && !pickedProv && !pickedKey) return { ...s, scoped: false };
  const mainBase = String(s.baseUrl ?? '').trim();
  const sameTarget = !pickedBase || sameOriginSafe(pickedBase, mainBase);
  return {
    ...s,
    provider: pickedProv || s.provider,
    baseUrl: pickedBase || mainBase,
    apiKey: pickedKey || (sameTarget ? String(s.apiKey ?? '') : ''),
    headers: sameTarget ? (s.headers ?? {}) : {},
    model: pickedModel || s.model,
    scoped: true,
  };
}

/**
 * 解析辅助任务（摘要压缩 / 状态补抽）用的模型设置。
 * auxModel 留空时完全回退主对话模型；换了不同源的 auxBaseUrl 且没配 auxApiKey 时不透传主 key。
 */
export function resolveAuxSettings(s = {}) {
  const auxModel = String(s.auxModel ?? '').trim();
  if (!auxModel) return { ...s, isAux: false };
  const out = resolveScopedSettings(s, 'aux');
  return { ...out, isAux: true };
}

/** 给前端看的版本：key 打码，只暴露「有没有」。 */
export function publicSettings(s) {
  const key = s.apiKey ?? '';
  const embKey = s.embeddingApiKey ?? '';
  const decKey = s.decisionApiKey ?? '';
  const auxKey = s.auxApiKey ?? '';
  const imgKey = s.imageApiKey ?? '';
  const trKey = s.translateApiKey ?? '';
  const ttsKey = s.ttsApiKey ?? '';
  const tavKey = s.tavilyApiKey ?? '';
  const mask = (v) => (v ? `${v.slice(0, 4)}••••${v.slice(-4)}` : '');
  return {
    ...s,
    apiKey: key ? `${key.slice(0, 4)}••••${key.slice(-4)}` : '',
    hasKey: !!key,
    embeddingApiKey: mask(embKey),
    hasEmbeddingKey: !!embKey,
    decisionApiKey: mask(decKey),
    hasDecisionKey: !!decKey,
    auxApiKey: mask(auxKey),
    hasAuxKey: !!auxKey,
    imageApiKey: mask(imgKey),
    hasImageKey: !!imgKey,
    translateApiKey: mask(trKey),
    hasTranslateKey: !!trKey,
    ttsApiKey: mask(ttsKey),
    hasTtsKey: !!ttsKey,
    tavilyApiKey: mask(tavKey),
    hasTavilyKey: !!tavKey,
    headers: s.headers ?? {},
    sources: settingSources(s),
    notes: settingNotes(s),
  };
}

export function hasKey(s) {
  return !!(s.apiKey && String(s.apiKey).trim());
}

/** 「能不能发请求」：有 key，或者请求头里已经带了鉴权。 */
export function canAuthenticate(s) {
  return hasKey(s) || hasHeaderAuth(normalizeHeadersSafe(s.headers));
}

export function normalizeHeadersSafe(input) {
  try {
    return normalizeHeaders(input);
  } catch {
    return {};
  }
}
