// 请求头拼装：把「我方的默认头 + 用户自定义头」合成一份，规则集中在这里。
//
// 三条规则：
//   1. 用户自定义头永远最后合并 —— 想覆盖 content-type 或自带 Authorization 都行；
//   2. 自定义头里已经有鉴权头（authorization / x-api-key / api-key / x-goog-api-key）时，
//      不要再塞一个空 key 上去（否则会把用户自己的鉴权冲掉）；
//   3. 键统一小写，`X-Api-Key` 和 `x-api-key` 不该被当成两个头。
export const ANTHROPIC_VERSION = '2023-06-01';

const AUTH_KEYS = ['authorization', 'x-api-key', 'api-key', 'x-goog-api-key'];

export function lowerHeaders(headers = {}) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    const key = String(k ?? '').trim().toLowerCase();
    const val = String(v ?? '').trim();
    if (key && val) out[key] = val;
  }
  return out;
}

export function hasAuthHeader(headers = {}) {
  const lower = lowerHeaders(headers);
  return AUTH_KEYS.some((k) => k in lower);
}

/**
 * @param {{provider:'openai'|'anthropic'|'gemini', apiKey?:string, custom?:object, base?:object}} opts
 * @returns {Record<string,string>}
 */
export function buildHeaders({ provider, apiKey = '', custom = {}, base = {} } = {}) {
  const lower = lowerHeaders(custom);
  const out = { ...base };

  if (!hasAuthHeader(lower) && apiKey) {
    if (provider === 'anthropic') out['x-api-key'] = apiKey;
    else if (provider === 'gemini') out['x-goog-api-key'] = apiKey;
    else out.authorization = `Bearer ${apiKey}`;
  }
  Object.assign(out, lower);

  if (provider === 'anthropic') {
    // 版本头是 Anthropic 的硬要求；用户显式给了就听用户的
    if (!('anthropic-version' in out)) out['anthropic-version'] = ANTHROPIC_VERSION;
  }
  return out;
}
