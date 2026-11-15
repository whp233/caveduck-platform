// Anthropic 原生 provider（Messages API）。
//
// 与 OpenAI 的两处硬差异，都在适配层里消化：
//   1. system 是顶层字段，且只认一条 —— 我们把 messages 里所有 system 合并后传顶层；
//   2. 角色只有 user / assistant，模型侧叫 assistant（和 OpenAI 一致），但要显式删掉空消息。
// 事件契约与 openai.js 完全一致：delta / reasoning / usage / done。
import { ProviderError } from './openai.js';
import { buildHeaders, hasAuthHeader } from './auth.js';

const DEFAULT_BASE = 'https://api.anthropic.com/v1';
const API_VERSION = '2023-06-01';

/** 把统一 messages 拆成 Anthropic 的 { system, messages }。 */
export function toAnthropicMessages(messages = []) {
  const systemParts = [];
  const out = [];
  for (const m of messages) {
    const content = String(m?.content ?? '');
    if (!content) continue;
    if (m.role === 'system') { systemParts.push(content); continue; }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (out.length && out[out.length - 1].role === role) {
      // Anthropic 要求 user/assistant 交替：相邻同角色就合并，别硬塞空消息
      out[out.length - 1].content += `\n\n${content}`;
    } else {
      out.push({ role, content });
    }
  }
  return { system: systemParts.join('\n\n'), messages: out };
}

function sseEventsFor(line, state) {
  if (line === '') {
    const payload = state.data.join('\n');
    state.data = [];
    if (!payload) return null;
    let obj;
    try { obj = JSON.parse(payload); } catch { return null; }
    const out = [];
    switch (obj.type) {
      case 'content_block_delta':
        if (obj.delta?.type === 'text_delta') out.push({ type: 'delta', text: obj.delta.text });
        else if (obj.delta?.type === 'thinking_delta') out.push({ type: 'reasoning', text: obj.delta.thinking });
        break;
      case 'message_start':
        if (obj.message?.usage) out.push({ type: 'usage', usage: obj.message.usage });
        break;
      case 'message_delta':
        if (obj.usage) out.push({ type: 'usage', usage: obj.usage });
        if (obj.delta?.stop_reason) state.finishReason = obj.delta.stop_reason;
        break;
      case 'error':
        throw new ProviderError(`服务端报错：${obj.error?.message ?? JSON.stringify(obj.error)}`);
      default:
        break;
    }
    return out.length ? out : null;
  }
  if (line.startsWith(':')) return null;
  if (line.startsWith('data:')) state.data.push(line.slice(5).replace(/^ /, ''));
  return null;
}

export async function* streamChat(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = 'claude-sonnet-4-5',
    messages = [],
    temperature = 1,
    maxTokens = 1024,
    signal,
    extra = {},
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 180_000,
  } = opts ?? {};

  if (!apiKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key（Anthropic 用 x-api-key）');
  const { system, messages: msgs } = toAnthropicMessages(messages);
  if (!msgs.length) throw new ProviderError('messages 不能为空');

  const url = `${String(baseUrl).replace(/\/+$/, '')}/messages`;
  const body = {
    model,
    max_tokens: maxTokens,
    messages: msgs,
    temperature,
    stream: true,
    ...(system ? { system } : {}),
    ...extra,
  };

  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: buildHeaders({
        provider: 'anthropic',
        apiKey,
        custom: headers,
        base: { 'content-type': 'application/json', accept: 'text/event-stream', 'anthropic-version': API_VERSION },
      }),
      body: JSON.stringify(body),
      signal: composite,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw new ProviderError('请求被中止');
    throw new ProviderError(`连不上 ${url}：${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}：${text.slice(0, 500)}`, { status: res.status, body: text });
  }
  if (!res.body) throw new ProviderError('服务端没有返回流');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const state = { data: [], finishReason: null };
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
        const evs = sseEventsFor(line, state);
        if (evs) pending.push(...evs);
      }
      for (const ev of pending) yield ev;
    }
    if (state.data.length) for (const ev of sseEventsFor('', state) ?? []) yield ev;
    yield { type: 'done', finishReason: state.finishReason ?? 'end_turn' };
  } finally {
    try { await reader.cancel(); } catch { /* 已结束 */ }
  }
}

export async function complete(opts) {
  const {
    baseUrl = DEFAULT_BASE,
    apiKey,
    model = 'claude-sonnet-4-5',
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

  const { system, messages: msgs } = toAnthropicMessages(messages);
  const url = `${String(baseUrl).replace(/\/+$/, '')}/messages`;
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: buildHeaders({
      provider: 'anthropic',
      apiKey,
      custom: headers,
      base: { 'content-type': 'application/json', accept: 'application/json', 'anthropic-version': API_VERSION },
    }),
    body: JSON.stringify({
      model, max_tokens: maxTokens, messages: msgs, temperature, ...(system ? { system } : {}), ...extra,
    }),
    signal: composite,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}：${text.slice(0, 500)}`, { status: res.status, body: text });
  }
  const json = await res.json();
  const text = (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  return { text, usage: json.usage ?? null, finishReason: json.stop_reason ?? null, raw: json };
}
