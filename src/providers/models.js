// 拉取「这家网关现在有哪些模型」。
//
// 为什么要做：模型名手打必错。DeepSeek 只有 deepseek-chat / deepseek-reasoner，
// 手写一个 deepseek-flash 会得到一个 400，而界面上看起来「key 都填对了却不回话」。
// 让服务端去问一遍，用户从列表里挑，这一类问题就没了。
//
// 三个厂商的列表接口形状不同，都在这里消化掉，对外统一成：
//   { items:[{ id, label, contextLength, createdAt }], total, url }
import { ProviderError } from './openai.js';
import { buildHeaders } from './auth.js';

// 注意：settings.js 不 import 本文件，所以这里没有循环依赖。

function authHeaders(providerId, apiKey, headers) {
  return buildHeaders({ provider: providerId, apiKey, custom: headers, base: { accept: 'application/json' } });
}

function pickItems(list, mapper) {
  const items = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const item = mapper(raw);
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  return items;
}

async function getJson(url, { headers, fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json', ...headers }, signal: timeout });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new ProviderError('拉取模型列表超时（20s）', { status: 0 });
    throw new ProviderError(`连不上 ${url}：${err.message}`, { status: 0 });
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = text.slice(0, 400);
    try {
      const j = JSON.parse(text);
      detail = j?.error?.message ?? j?.message ?? detail;
    } catch { /* 原样 */ }
    throw new ProviderError(`HTTP ${res.status}：${detail}`, { status: res.status, body: text });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('返回的不是 JSON（地址可能填错了，或者需要先过一层代理）', { body: text.slice(0, 200) });
  }
}

const trim = (base) => String(base ?? '').replace(/\/+$/, '');

/** OpenAI 兼容：GET {base}/models */
export async function listOpenAI({ baseUrl, apiKey, headers, fetchImpl, timeoutMs, types = null } = {}) {
  const url = `${trim(baseUrl)}/models`;
  const json = await getJson(url, { headers: authHeaders('openai', apiKey, headers), fetchImpl, timeoutMs });
  const raw = json?.data ?? json?.models ?? (Array.isArray(json) ? json : []);
  // types 过滤：embedding / decision / chat。网关不报 type 的一律当 chat，
  // 所以 types 里有 chat 时不能把「没写 type」的模型筛掉。
  const want = Array.isArray(types) && types.length ? new Set(types.map((t) => String(t).toLowerCase())) : null;
  const items = pickItems(raw, (m) => {
    const type = String(m?.type ?? m?.model_type ?? 'chat').toLowerCase();
    if (want && !want.has(type)) return null;
    return {
      id: String(m?.id ?? m?.name ?? ''),
      label: String(m?.name ?? m?.display_name ?? m?.id ?? ''),
      type,
      contextLength: m?.context_length ?? m?.context_window ?? m?.max_context_length ?? m?.limit?.context ?? null,
      outputLimit: m?.limit?.output ?? null,
      createdAt: m?.created ?? null,
      ownedBy: m?.owned_by ?? null,
      // 网关把「这个模型该用哪个 endpoint」写在 api 里（OpenCode Go 实测有）
      apiBase: m?.api?.embeddings?.base_url || m?.api?.systemone?.base_url || '',
      // 决策模型只吃 decision 输出；embedding 只吃文本
      outputModalities: Array.isArray(m?.modalities?.output) ? m.modalities.output : null,
      inputModalities: Array.isArray(m?.modalities?.input) ? m.modalities.input : null,
    };
  });
  return { items, total: items.length, url };
}

/** Anthropic：GET {base}/models?limit=1000 */
export async function listAnthropic({ baseUrl, apiKey, headers, fetchImpl, timeoutMs } = {}) {
  const url = `${trim(baseUrl)}/models?limit=1000`;
  const json = await getJson(url, { headers: authHeaders('anthropic', apiKey, headers), fetchImpl, timeoutMs });
  const items = pickItems(json?.data ?? [], (m) => ({
    id: String(m?.id ?? ''),
    label: String(m?.display_name ?? m?.id ?? ''),
    createdAt: m?.created_at ?? null,
  }));
  return { items, total: items.length, url };
}

/** Gemini：GET {base}/models，key 走 x-goog-api-key 头（不进 URL） */
export async function listGemini({ baseUrl, apiKey, headers, fetchImpl, timeoutMs } = {}) {
  const url = `${trim(baseUrl)}/models`;
  const auth = authHeaders('gemini', apiKey, headers);
  const json = await getJson(url, { headers: auth, fetchImpl, timeoutMs });
  const items = pickItems(json?.models ?? [], (m) => {
    const name = String(m?.name ?? '').replace(/^models\//, '');
    const methods = m?.supportedGenerationMethods ?? [];
    if (methods.length && !methods.includes('generateContent')) return null;
    return {
      id: name,
      label: String(m?.displayName ?? name),
      contextLength: m?.inputTokenLimit ?? null,
      outputLimit: m?.outputTokenLimit ?? null,
    };
  });
  return { items, total: items.length, url };
}

export async function listFake() {
  return {
    items: [
      { id: 'fake-echo', label: '本地假模型（回声）' },
      { id: 'fake-lorem', label: '本地假模型（长段落）' },
    ],
    total: 2,
    url: '',
  };
}

export const MODEL_LISTERS = {
  openai: listOpenAI,
  anthropic: listAnthropic,
  gemini: listGemini,
  fake: listFake,
};
