// 全局设置：一个 JSON 文件，外加环境变量覆盖。
//
// 为什么不用数据库表：设置是「人改的东西」，不是业务数据；放文件里能直接手改、能备份、
// 也天然被 .gitignore 挡住（里面有 api key）。
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SETTINGS = {
  provider: 'openai',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  temperature: 1.0,
  maxTokens: 900,
  budget: 12000,
  tokenFactor: 1,
  apiKey: '',
  historyLimit: 24,
  retrieval: true,
  retrievalLimit: 3,
  stateProtocol: '',
  // 记忆压缩（M4）
  memory: true,
  memoryThreshold: 24,      // 未压缩条数达到该值自动压缩
  memoryKeepRecent: 8,      // 最近多少条保留原文
  summaryMaxChars: 600,     // 摘要长度上限
};

const ENV_KEYS = {
  apiKey: ['CAVEDUCK_API_KEY', 'DEEPSEEK_API_KEY'],
  baseUrl: ['CAVEDUCK_BASE_URL'],
  model: ['CAVEDUCK_MODEL'],
  provider: ['CAVEDUCK_PROVIDER'],
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function coerce(patch = {}) {
  const out = {};
  if (patch.provider !== undefined) out.provider = String(patch.provider);
  if (patch.baseUrl !== undefined) out.baseUrl = String(patch.baseUrl).trim();
  if (patch.model !== undefined) out.model = String(patch.model).trim();
  if (patch.apiKey !== undefined) out.apiKey = String(patch.apiKey).trim();
  if (patch.temperature !== undefined) out.temperature = clamp(Number(patch.temperature) || 0, 0, 2);
  if (patch.maxTokens !== undefined) out.maxTokens = Math.round(clamp(Number(patch.maxTokens) || 0, 64, 8192));
  if (patch.budget !== undefined) out.budget = Math.round(clamp(Number(patch.budget) || 0, 1000, 200000));
  if (patch.tokenFactor !== undefined) out.tokenFactor = clamp(Number(patch.tokenFactor) || 1, 0.5, 3);
  if (patch.historyLimit !== undefined) out.historyLimit = Math.round(clamp(Number(patch.historyLimit) || 0, 2, 200));
  if (patch.retrieval !== undefined) out.retrieval = !!patch.retrieval;
  if (patch.retrievalLimit !== undefined) out.retrievalLimit = Math.round(clamp(Number(patch.retrievalLimit) || 0, 0, 20));
  if (patch.stateProtocol !== undefined) out.stateProtocol = String(patch.stateProtocol);
  if (patch.memory !== undefined) out.memory = !!patch.memory;
  if (patch.memoryThreshold !== undefined) out.memoryThreshold = Math.round(clamp(Number(patch.memoryThreshold) || 0, 6, 500));
  if (patch.memoryKeepRecent !== undefined) out.memoryKeepRecent = Math.round(clamp(Number(patch.memoryKeepRecent) || 0, 2, 40));
  if (patch.summaryMaxChars !== undefined) out.summaryMaxChars = Math.round(clamp(Number(patch.summaryMaxChars) || 0, 200, 2000));
  return out;
}

export function settingsPath(dataDir) {
  return path.join(dataDir, 'settings.json');
}

export function loadSettings({ dataDir }) {
  const file = settingsPath(dataDir);
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* 没配过就用默认值 */ }
  return { ...DEFAULT_SETTINGS, ...coerce(stored) };
}

export function saveSettings({ dataDir }, patch = {}) {
  const next = { ...loadSettings({ dataDir }), ...coerce(patch) };
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${settingsPath(dataDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, settingsPath(dataDir));      // 原子写：断电也不会留下半个文件
  return next;
}

/** 环境变量优先于文件（临时换 key / 换模型时不用改文件）。 */
export function runtimeSettings(loaded) {
  const out = { ...loaded };
  for (const [field, keys] of Object.entries(ENV_KEYS)) {
    for (const k of keys) {
      const v = process.env[k];
      if (v) { out[field] = v; break; }
    }
  }
  return out;
}

/** 给前端看的版本：key 打码，只暴露「有没有」。 */
export function publicSettings(s) {
  const key = s.apiKey ?? '';
  return {
    ...s,
    apiKey: key ? `${key.slice(0, 4)}••••${key.slice(-4)}` : '',
    hasKey: !!key,
  };
}

export function hasKey(s) {
  return !!(s.apiKey && String(s.apiKey).trim());
}
