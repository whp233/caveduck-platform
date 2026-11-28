// OpenAI 兼容 provider（DeepSeek / OpenRouter / 本地 llama.cpp / vLLM 都能用）。
//
// 只做两件事：发请求、解 SSE。支持：
//   - 正文 / 原生 reasoning / 字面 `<thinking>...</thinking>` 分流（tavern-home 经验）
//   - 多模态 image attachments -> image_url
//   - Function / Tool Calling + [DONE] 后尾包（cost/usage）容错
// 事件契约（异步生成器）：
//   { type:'delta', text }        正文增量
//   { type:'reasoning', text }    推理增量
//   { type:'tool_calls', calls }  模型请求调用工具
//   { type:'usage', usage }       服务端 token 用量
//   { type:'done', finishReason, truncated } 流结束
import { buildHeaders, hasAuthHeader } from './auth.js';
import { createLiteralThinkingSplitter, isPlaceholderKey } from '../core/text.js';

export class ProviderError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.body = body;
  }
}

const DEFAULT_BASE = 'https://api.deepseek.com/v1';

export function toOpenAiApiMessages(messages = []) {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.tool_call_id ?? m.toolCallId ?? '',
        content: String(m.content ?? ''),
      };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      return {
        role: 'assistant',
        content: m.content ?? null,
        tool_calls: m.tool_calls,
      };
    }
    const atts = Array.isArray(m.attachments) ? m.attachments.filter((a) => a?.dataUrl || a?.base64) : [];
    if (!atts.length || m.role === 'system') {
      return { role: m.role, content: m.content };
    }
    return {
      role: m.role,
      content: [
        { type: 'text', text: String(m.content ?? '') },
        ...atts.map((a) => ({
          type: 'image_url',
          image_url: {
            url: a.dataUrl || `data:${a.mime || 'image/png'};base64,${a.base64}`,
          },
        })),
      ],
    };
  });
}

function accumulateToolCalls(acc, deltas = []) {
  for (const d of deltas) {
    const idx = Number.isInteger(d.index) ? d.index : 0;
    const prev = acc.get(idx) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
    if (d.id) prev.id = d.id;
    if (d.function?.name) prev.function.name += d.function.name;
    if (typeof d.function?.arguments === 'string') prev.function.arguments += d.function.arguments;
    acc.set(idx, prev);
  }
}

function sseEventsFor(line, state) {
  if (line === '') {
    const payload = state.dataLines.join('\n');
    state.dataLines = [];
    if (!payload) return null;
    if (payload.trim() === '[DONE]') {
      state.gotDone = true;
      return [{ type: 'done-sentinel' }];
    }
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      if (state.gotDone) return null;
      throw new ProviderError(`SSE 数据不是合法 JSON：${payload.slice(0, 200)}`, { body: payload });
    }
    if (obj.error) throw new ProviderError(`服务端报错：${obj.error.message ?? JSON.stringify(obj.error)}`, { body: payload });

    const out = [];
    if (obj.usage) out.push({ type: 'usage', usage: obj.usage });

    // [DONE] 之后的纯 cost/usage 收尾包安全放行，避免整轮被当成坏流（DeepSeek-v4 实测坑）
    if (state.gotDone) return out.length ? out : null;

    const choice = obj.choices?.[0];
    if (choice?.delta?.content) out.push({ type: 'delta', text: choice.delta.content });
    const reasoning = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? choice?.delta?.thinking;
    if (reasoning) out.push({ type: 'reasoning', text: reasoning });
    if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length) {
      accumulateToolCalls(state.toolCalls, choice.delta.tool_calls);
    }
    if (choice?.finish_reason) {
      state.finishReason = choice.finish_reason;
      out.push({ type: 'finish', finishReason: choice.finish_reason });
    }
    return out.length ? out : null;
  }
  if (line.startsWith(':')) return null;
  if (line.startsWith('data:')) state.dataLines.push(line.slice(5).replace(/^ /, ''));
  return null;
}

/** 流式对话。 */
export async function* streamChat(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = 'deepseek-chat',
    messages,
    temperature = 1.0,
    maxTokens,
    topP,
    tools,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 180_000,
  } = opts ?? {};

  const usableKey = isPlaceholderKey(apiKey) ? '' : apiKey;
  if (!usableKey && !hasAuthHeader(headers)) {
    throw new ProviderError('缺少 API key（设置页填，或设 CAVEDUCK_API_KEY，或在自定义请求头里写 Authorization）');
  }
  if (!Array.isArray(messages) || messages.length === 0) throw new ProviderError('messages 不能为空');

  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const toolDefs = Array.isArray(tools) && tools.length
    ? tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description ?? '',
        parameters: t.parameters ?? { type: 'object', properties: {} },
      },
    }))
    : null;

  const body = {
    model,
    messages: toOpenAiApiMessages(messages),
    temperature,
    stream: true,
    stream_options: { include_usage: true },
    ...(Number.isFinite(maxTokens) ? { max_tokens: maxTokens } : {}),
    ...(Number.isFinite(topP) ? { top_p: topP } : {}),
    ...(toolDefs ? { tools: toolDefs, tool_choice: 'auto' } : {}),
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
        apiKey: usableKey,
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
  const state = { dataLines: [], finishReason: null, gotDone: false, toolCalls: new Map() };
  let buf = '';
  const pendingOut = [];
  const splitter = createLiteralThinkingSplitter(
    (text) => pendingOut.push({ type: 'delta', text }),
    (text) => pendingOut.push({ type: 'reasoning', text }),
  );
  let emittedDone = false;

  const mapAndYield = (ev) => {
    if (ev.type === 'delta') {
      splitter.feed(ev.text);
      const batch = pendingOut.splice(0, pendingOut.length);
      return batch;
    }
    if (ev.type === 'done-sentinel') return [];
    return [ev];
  };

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
      for (const ev of pending) {
        for (const outEv of mapAndYield(ev)) yield outEv;
      }
    }
    if (buf.trim()) {
      for (const ev of sseEventsFor(buf.replace(/\r$/, ''), state) ?? []) {
        for (const outEv of mapAndYield(ev)) yield outEv;
      }
      for (const ev of sseEventsFor('', state) ?? []) {
        for (const outEv of mapAndYield(ev)) yield outEv;
      }
    } else if (state.dataLines.length) {
      for (const ev of sseEventsFor('', state) ?? []) {
        for (const outEv of mapAndYield(ev)) yield outEv;
      }
    }
    splitter.flush();
    for (const outEv of pendingOut.splice(0, pendingOut.length)) yield outEv;
    if (state.toolCalls.size) {
      const calls = [...state.toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c]) => c)
        .filter((c) => c.function?.name);
      if (calls.length) yield { type: 'tool_calls', calls };
    }
    if (!emittedDone) {
      emittedDone = true;
      const fr = state.finishReason ?? 'stop';
      yield { type: 'done', finishReason: fr, truncated: fr === 'length' };
    }
  } finally {
    try { await reader.cancel(); } catch { /* 已结束 */ }
  }
}

/** 非流式。状态块漏写时的补抽、摘要压缩、翻译、导演层规划都用它。 */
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
  const usableKey = isPlaceholderKey(apiKey) ? '' : apiKey;
  if (!usableKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key');
  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model,
    messages: toOpenAiApiMessages(messages),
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
      apiKey: usableKey,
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
