// Google Gemini 原生 provider（generativelanguage v1beta，streamGenerateContent + alt=sse）。
// 支持多模态 inlineData 图片附件、functionDeclarations / functionCall 工具调用、literal thinking 分流。
import { ProviderError } from './openai.js';
import { buildHeaders, hasAuthHeader } from './auth.js';
import { createLiteralThinkingSplitter, isPlaceholderKey } from '../core/text.js';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-2.5-pro';

function buildGeminiParts(m) {
  const parts = [];
  if (m?.role === 'tool') {
    let parsed = {};
    try { parsed = JSON.parse(String(m.content ?? '{}')); } catch { parsed = { result: String(m.content ?? '') }; }
    parts.push({ functionResponse: { name: m.name || 'tool', response: parsed } });
    return parts;
  }
  if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    if (String(m.content ?? '').trim()) parts.push({ text: String(m.content) });
    for (const tc of m.tool_calls) {
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = {}; }
      parts.push({ functionCall: { name: tc.function?.name, args } });
    }
    return parts;
  }
  const atts = Array.isArray(m?.attachments) ? m.attachments.filter((a) => a?.base64 || a?.dataUrl) : [];
  for (const a of atts) {
    let mimeType = a.mime || 'image/png';
    let b64 = a.base64 || '';
    if (!b64 && a.dataUrl) {
      const hit = /^data:([^;]+);base64,(.+)$/.exec(a.dataUrl);
      if (hit) { mimeType = hit[1]; b64 = hit[2]; }
    }
    if (b64) parts.push({ inlineData: { mimeType, data: b64 } });
  }
  const text = String(m?.content ?? '');
  if (text) parts.push({ text });
  return parts;
}

export function toGeminiContents(messages = []) {
  const leadingSystem = [];
  const tailSystem = [];
  const contents = [];
  let seenTurn = false;
  const pushRoleParts = (role, parts) => {
    if (!parts.length) return;
    if (contents.length && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };
  for (const m of messages) {
    if (m.role === 'system') {
      const t = String(m?.content ?? '');
      if (t) {
        if (!seenTurn) leadingSystem.push(t);
        else tailSystem.push(t);
      }
      continue;
    }
    const parts = buildGeminiParts(m);
    if (!parts.length) continue;
    seenTurn = true;
    pushRoleParts(m.role === 'assistant' ? 'model' : 'user', parts);
  }
  if (tailSystem.length) {
    const tailText = tailSystem.join('\n\n');
    const last = contents.at(-1);
    if (last && last.role === 'user') {
      last.parts = [{ text: tailText }, ...last.parts];
    } else if (last && last.role === 'model') {
      const lastUserIdx = contents.findLastIndex((c) => c.role === 'user');
      if (lastUserIdx >= 0) {
        contents[lastUserIdx].parts.push({ text: tailText });
      } else {
        contents.splice(contents.length - 1, 0, { role: 'user', parts: [{ text: tailText }] });
      }
    } else {
      contents.push({ role: 'user', parts: [{ text: tailText }] });
    }
  }
  return { systemInstruction: leadingSystem.length ? { parts: [{ text: leadingSystem.join('\n\n') }] } : null, contents };
}

function extractParts(json) {
  const parts = json?.candidates?.[0]?.content?.parts ?? [];
  const texts = [];
  const toolCalls = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (typeof p.text === 'string' && p.text) texts.push(p.text);
    if (p.functionCall?.name) {
      toolCalls.push({
        id: `gemini_${Date.now()}_${i}`,
        type: 'function',
        function: {
          name: p.functionCall.name,
          arguments: JSON.stringify(p.functionCall.args ?? {}),
        },
      });
    }
  }
  return { text: texts.join(''), toolCalls };
}

export async function* streamChat(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = DEFAULT_MODEL,
    messages = [],
    temperature = 1,
    maxTokens = 2048,
    tools,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 180_000,
  } = opts ?? {};

  const usableKey = isPlaceholderKey(apiKey) ? '' : apiKey;
  if (!usableKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key（Gemini 用 key 查询参数或 x-goog-api-key）');
  const { systemInstruction, contents } = toGeminiContents(messages);
  if (!contents.length) throw new ProviderError('messages 不能为空');

  const toolDecls = Array.isArray(tools) && tools.length
    ? [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object', properties: {} } })) }]
    : null;

  const base = String(baseUrl).replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const body = {
    contents,
    generationConfig: { temperature, maxOutputTokens: maxTokens },
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(toolDecls ? { tools: toolDecls } : {}),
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
        apiKey: usableKey,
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
  const collectedCalls = [];
  const pendingOut = [];
  const splitter = createLiteralThinkingSplitter(
    (text) => pendingOut.push({ type: 'delta', text }),
    (text) => pendingOut.push({ type: 'reasoning', text }),
  );

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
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
        const parsed = extractParts(json);
        if (parsed.text) {
          splitter.feed(parsed.text);
          for (const ev of pendingOut.splice(0, pendingOut.length)) yield ev;
        }
        if (parsed.toolCalls.length) collectedCalls.push(...parsed.toolCalls);
        if (json.usageMetadata) lastUsage = json.usageMetadata;
        const reason = json.candidates?.[0]?.finishReason;
        if (reason) finishReason = reason;
      }
    }
    splitter.flush();
    for (const ev of pendingOut.splice(0, pendingOut.length)) yield ev;
    if (collectedCalls.length) yield { type: 'tool_calls', calls: collectedCalls };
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
    const fr = finishReason ?? 'STOP';
    yield { type: 'done', finishReason: fr, truncated: fr === 'MAX_TOKENS' };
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
  const usableKey = isPlaceholderKey(apiKey) ? '' : apiKey;
  if (!usableKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key');

  const { systemInstruction, contents } = toGeminiContents(messages);
  const base = String(baseUrl).replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: buildHeaders({
      provider: 'gemini',
      apiKey: usableKey,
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
    text: extractParts(json).text,
    usage: json.usageMetadata ? {
      prompt_tokens: json.usageMetadata.promptTokenCount ?? 0,
      completion_tokens: json.usageMetadata.candidatesTokenCount ?? 0,
    } : null,
    finishReason: json.candidates?.[0]?.finishReason ?? null,
    raw: json,
  };
}
