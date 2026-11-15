// Google Gemini 原生 provider（generativelanguage v1beta，streamGenerateContent + alt=sse）。
//
// 差异点：
//   1. 角色只有 user / model（assistant → model）；
//   2. system 走 systemInstruction.parts；
//   3. 流是 SSE，但每条 data 是一个完整的 GenerateContentResponse 片段。
// 事件契约与 openai.js 一致。
import { ProviderError } from './openai.js';
import { buildHeaders, hasAuthHeader } from './auth.js';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-2.5-pro';

export function toGeminiContents(messages = []) {
  const systemParts = [];
  const contents = [];
  for (const m of messages) {
    const text = String(m?.content ?? '');
    if (!text) continue;
    if (m.role === 'system') { systemParts.push(text); continue; }
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (contents.length && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts[0].text += `\n\n${text}`;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  return { systemInstruction: systemParts.length ? { parts: [{ text: systemParts.join('\n\n') }] } : null, contents };
}

function extractText(json) {
  const parts = json?.candidates?.[0]?.content?.parts ?? [];
  return parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('');
}

export async function* streamChat(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = DEFAULT_MODEL,
    messages = [],
    temperature = 1,
    maxTokens = 2048,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 180_000,
  } = opts ?? {};

  if (!apiKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key（Gemini 用 key 查询参数或 x-goog-api-key）');
  const { systemInstruction, contents } = toGeminiContents(messages);
  if (!contents.length) throw new ProviderError('messages 不能为空');

  const base = String(baseUrl).replace(/\/+$/, '');
  // key 一律走 x-goog-api-key 头，不放 URL：URL 会进日志、进 referer、进报错文本
  const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const body = {
    contents,
    generationConfig: { temperature, maxOutputTokens: maxTokens },
    ...(systemInstruction ? { systemInstruction } : {}),
    ...extra,
  };

  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: buildHeaders({
        provider: 'gemini',
        apiKey,
        custom: headers,
        base: { 'content-type': 'application/json', accept: 'text/event-stream' },
      }),
      body: JSON.stringify(body),
      signal: composite,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw new ProviderError('请求被中止');
    throw new ProviderError(`连不上 Gemini：${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}：${text.slice(0, 500)}`, { status: res.status, body: text });
  }
  if (!res.body) throw new ProviderError('服务端没有返回流');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let lastUsage = null;
  let finishReason = null;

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
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let json;
        try { json = JSON.parse(payload); } catch { continue; }
        if (json.error) throw new ProviderError(`服务端报错：${json.error.message ?? '未知错误'}`);
        const text = extractText(json);
        if (text) pending.push({ type: 'delta', text });
        if (json.usageMetadata) lastUsage = json.usageMetadata;
        const reason = json.candidates?.[0]?.finishReason;
        if (reason) finishReason = reason;
      }
      for (const ev of pending) yield ev;
    }
    if (lastUsage) {
      yield {
        type: 'usage',
        usage: {
          prompt_tokens: lastUsage.promptTokenCount ?? 0,
          completion_tokens: lastUsage.candidatesTokenCount ?? 0,
          total_tokens: lastUsage.totalTokenCount ?? 0,
        },
      };
    }
    yield { type: 'done', finishReason: finishReason ?? 'STOP' };
  } finally {
    try { await reader.cancel(); } catch { /* 已结束 */ }
  }
}

export async function complete(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = DEFAULT_MODEL,
    messages = [],
    temperature = 0.3,
    maxTokens = 512,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 120_000,
  } = opts ?? {};
  if (!apiKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key');

  const { systemInstruction, contents } = toGeminiContents(messages);
  const base = String(baseUrl).replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: buildHeaders({
      provider: 'gemini',
      apiKey,
      custom: headers,
      base: { 'content-type': 'application/json', accept: 'application/json' },
    }),
    body: JSON.stringify({
      contents,
      generationConfig: { temperature, maxOutputTokens: maxTokens },
      ...(systemInstruction ? { systemInstruction } : {}),
      ...extra,
    }),
    signal: composite,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}：${text.slice(0, 500)}`, { status: res.status, body: text });
  }
  const json = await res.json();
  return {
    text: extractText(json),
    usage: json.usageMetadata ? {
      prompt_tokens: json.usageMetadata.promptTokenCount ?? 0,
      completion_tokens: json.usageMetadata.candidatesTokenCount ?? 0,
    } : null,
    finishReason: json.candidates?.[0]?.finishReason ?? null,
    raw: json,
  };
}
