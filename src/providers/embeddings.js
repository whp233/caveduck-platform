// OpenAI 兼容的 /embeddings 客户端。
//
// 兼容面（都是实测过的）：
//   https://api.openai.com/v1            -> /v1/embeddings
//   https://opencode.ai/inference/go/openai/v1 -> /v1/embeddings
//   https://api.deepseek.com/v1          -> /v1/embeddings
//   https://xxx/v1/chat/completions      -> 去掉尾巴换成 /embeddings
//   直接给 .../embeddings                -> 原样用
//
// 不依赖 provider 名字：embedding 是独立协议，跟聊天协议不必同一家。
import { ProviderError } from './openai.js';
import { buildHeaders } from './auth.js';

const trim = (s) => String(s ?? '').trim().replace(/\/+$/, '');

export function embeddingsEndpoint(baseUrl) {
  const base = trim(baseUrl);
  if (!base) return '';
  if (/\/embeddings$/i.test(base)) return base;
  if (/\/chat\/completions$/i.test(base)) return base.replace(/\/chat\/completions$/i, '/embeddings');
  if (/\/responses$/i.test(base)) return base.replace(/\/responses$/i, '/embeddings');
  return `${base}/embeddings`;
}

export class EmbeddingError extends Error {
  constructor(message, { status = 0, body = '', url = '' } = {}) {
    super(message);
    this.name = 'EmbeddingError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

/**
 * 把一批文本变成向量。
 * @param {{baseUrl:string, apiKey?:string, headers?:object, model:string,
 *          input:string[]|string, fetchImpl?:Function, timeoutMs?:number, signal?:AbortSignal}} opts
 * @returns {Promise<{model:string, dim:number, vectors:Float32Array[], usage:object|null, url:string}>}
 */
export async function embed({
  baseUrl, apiKey = '', headers = {}, model, input,
  fetchImpl = globalThis.fetch, timeoutMs = 20_000, signal = null,
} = {}) {
  const url = embeddingsEndpoint(baseUrl);
  if (!url) throw new EmbeddingError('没有配置向量模型地址（embeddingBaseUrl / baseUrl 都为空）');
  if (!model) throw new EmbeddingError('没有配置向量模型名（embeddingModel 为空）');

  const texts = (Array.isArray(input) ? input : [input]).map((t) => String(t ?? ''));
  if (!texts.length) throw new EmbeddingError('embed() 需要至少一段文本');
  if (texts.length > 128) throw new EmbeddingError(`单次最多 128 段文本（收到 ${texts.length}）`);

  const timeout = signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: buildHeaders({
        provider: 'openai',
        apiKey,
        custom: headers,
        base: { 'content-type': 'application/json', accept: 'application/json' },
      }),
      body: JSON.stringify({ model, input: texts, encoding_format: 'float' }),
      signal: timeout,
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new EmbeddingError(`向量请求超时（${Math.round(timeoutMs / 1000)}s）：${url}`, { url });
    }
    throw new EmbeddingError(`连不上向量接口 ${url}：${err.message}`, { url });
  }

  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = raw.slice(0, 300);
    try {
      const j = JSON.parse(raw);
      detail = j?.error?.message ?? j?.message ?? detail;
    } catch { /* 原样 */ }
    throw new EmbeddingError(`向量接口 HTTP ${res.status}：${detail}`, { status: res.status, body: raw, url });
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new EmbeddingError('向量接口返回的不是 JSON（地址可能指到了网页而不是 API）', { body: raw.slice(0, 200), url });
  }

  const rows = Array.isArray(json?.data) ? json.data : [];
  if (rows.length !== texts.length) {
    throw new EmbeddingError(`向量数量不匹配：发 ${texts.length} 段，回 ${rows.length} 段`, { body: raw, url });
  }
  // 有些网关不保证顺序，按 index 回填
  const ordered = new Array(texts.length);
  rows.forEach((row, fallbackIndex) => {
    const idx = Number.isInteger(row?.index) ? row.index : fallbackIndex;
    const vec = row?.embedding;
    if (!Array.isArray(vec) || !vec.length) {
      throw new EmbeddingError(`第 ${idx} 段没有 embedding 数组`, { body: raw, url });
    }
    ordered[idx] = Float32Array.from(vec);
  });
  if (ordered.some((v) => !v)) throw new EmbeddingError('向量接口少回了某些 index', { body: raw, url });

  const dim = ordered[0].length;
  if (ordered.some((v) => v.length !== dim)) throw new EmbeddingError('同一批向量维度不一致', { body: raw, url });

  return {
    model: String(json?.model ?? model),
    dim,
    vectors: ordered,
    usage: json?.usage ?? null,
    url,
  };
}

/** 按批次切开，避免一次塞太多（各家上限不同，16 段是安全值）。 */
export function chunkTexts(texts, size = 16) {
  const n = Math.max(1, Number(size) || 16);
  const out = [];
  for (let i = 0; i < texts.length; i += n) out.push(texts.slice(i, i + n));
  return out;
}

export { ProviderError };
