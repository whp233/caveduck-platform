// OpenAI 兼容 provider（DeepSeek / OpenRouter / 本地 llama.cpp / vLLM 都能用）。
//
// 只做两件事：发请求、解 SSE。不做重试、不做降级、不碰业务。
// 事件契约（异步生成器）：
//   { type:'delta', text }        正文增量
//   { type:'reasoning', text }    推理增量（DeepSeek-R1 之类，可选）
//   { type:'usage', usage }       服务端 token 用量
//   { type:'done', finishReason } 流结束
import { buildHeaders, hasAuthHeader } from './auth.js';

export class ProviderError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.body = body;
  }
}

const DEFAULT_BASE = 'https://api.deepseek.com/v1';

function sseEventsFor(line, state) {
  if (line === '') {
    const payload = state.dataLines.join('\n');
    state.dataLines = [];
    if (!payload) return null;
    if (payload.trim() === '[DONE]') return [{ type: 'done', finishReason: state.finishReason ?? 'stop' }];
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch (err) {
      throw new ProviderError(`SSE 数据不是合法 JSON：${payload.slice(0, 200)}`, { body: payload });
    }
    const out = [];
    const choice = obj.choices?.[0];
    if (choice?.delta?.content) out.push({ type: 'delta', text: choice.delta.content });
    const reasoning = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? choice?.delta?.thinking;
    if (reasoning) out.push({ type: 'reasoning', text: reasoning });
    if (choice?.finish_reason) {
      state.finishReason = choice.finish_reason;
      out.push({ type: 'finish', finishReason: choice.finish_reason });
    }
    if (obj.usage) out.push({ type: 'usage', usage: obj.usage });
    if (obj.error) throw new ProviderError(`服务端报错：${obj.error.message ?? JSON.stringify(obj.error)}`, { body: payload });
    return out.length ? out : null;
  }
  if (line.startsWith(':')) return null;            // SSE 注释（keep-alive）
  if (line.startsWith('data:')) state.dataLines.push(line.slice(5).replace(/^ /, ''));
  return null;
}

/**
 * 流式对话。
 * @param {object} opts
 *   baseUrl / apiKey / model / messages / temperature / maxTokens / topP
 *   signal、extra（原样并进 body）、headers、fetchImpl（测试注入）、timeoutMs
 */
export async function* streamChat(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = 'deepseek-chat',
    messages,
    temperature = 1.0,
    maxTokens,
    topP,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 180_000,
  } = opts ?? {};

  if (!apiKey && !hasAuthHeader(headers)) {
    throw new ProviderError('缺少 API key（设置页填，或设 CAVEDUCK_API_KEY，或在自定义请求头里写 Authorization）');
  }
  if (!Array.isArray(messages) || messages.length === 0) throw new ProviderError('messages 不能为空');

  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model,
    messages,
    temperature,
    stream: true,
    stream_options: { include_usage: true },
    ...(Number.isFinite(maxTokens) ? { max_tokens: maxTokens } : {}),
    ...(Number.isFinite(topP) ? { top_p: topP } : {}),
    ...extra,
  };

  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: buildHeaders({
        provider: 'openai',
        apiKey,
        custom: headers,
        base: { 'content-type': 'application/json', accept: 'text/event-stream' },
      }),
      body: JSON.stringify(body),
      signal: composite,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw new ProviderError('请求被中止', { status: 0 });
    throw new ProviderError(`连不上 ${url}：${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}：${text.slice(0, 500)}`, { status: res.status, body: text });
  }
  if (!res.body) throw new ProviderError('服务端没有返回流（可能不是 SSE 接口）');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const state = { dataLines: [], finishReason: null };
  let buf = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const pending = [];
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        const events = sseEventsFor(line, state);
        if (events) pending.push(...events);
      }
      for (const ev of pending) yield ev;
    }
    // 有些实现最后没有空行，补一次 flush
    if (buf.trim()) {
      for (const ev of sseEventsFor(buf.replace(/\r$/, ''), state) ?? []) yield ev;
      for (const ev of sseEventsFor('', state) ?? []) yield ev;
    } else if (state.dataLines.length) {
      for (const ev of sseEventsFor('', state) ?? []) yield ev;
    }
    yield { type: 'done', finishReason: state.finishReason ?? 'stop' };
  } finally {
    try { await reader.cancel(); } catch { /* 已结束 */ }
  }
}

/** 非流式。状态块漏写时的补抽、摘要压缩都用它。 */
export async function complete(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = 'deepseek-chat',
    messages,
    temperature = 0.3,
    maxTokens,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 120_000,
  } = opts ?? {};
  if (!apiKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key');
  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model,
    messages,
    temperature,
    ...(Number.isFinite(maxTokens) ? { max_tokens: maxTokens } : {}),
    ...extra,
  };
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: buildHeaders({
      provider: 'openai',
      apiKey,
      custom: headers,
      base: { 'content-type': 'application/json', accept: 'application/json' },
    }),
    body: JSON.stringify(body),
    signal: composite,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}：${text.slice(0, 500)}`, { status: res.status, body: text });
  }
  const json = await res.json();
  const text = json.choices?.[0]?.message?.content ?? '';
  return { text, usage: json.usage ?? null, finishReason: json.choices?.[0]?.finish_reason ?? null, raw: json };
}
