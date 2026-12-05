// Anthropic 原生 provider（Messages API）。
//
// 与 OpenAI 的硬差异都在适配层消化：
//   1. system 是顶层字段，支持 promptCache ephemeral 断点；
//   2. 多模态图片（base64 content block）与 tool_use / tool_result；
//   3. 续写（assistant prefill）模式下，tailSystem 并入前一条 user，保持 assistant 在末位。
import { ProviderError } from './openai.js';
import { buildHeaders, hasAuthHeader } from './auth.js';
import { createLiteralThinkingSplitter, isPlaceholderKey } from '../core/text.js';

const DEFAULT_BASE = 'https://api.anthropic.com/v1';
const API_VERSION = '2023-06-01';

function buildAnthropicContent(m) {
  const text = String(m?.content ?? '');
  if (m?.role === 'tool') {
    return [{
      type: 'tool_result',
      tool_use_id: m.tool_call_id ?? m.toolCallId ?? '',
      content: text || '{}',
    }];
  }
  if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    const blocks = [];
    if (text) blocks.push({ type: 'text', text });
    for (const tc of m.tool_calls) {
      let inputObj = {};
      try { inputObj = JSON.parse(tc.function?.arguments || '{}'); } catch { inputObj = {}; }
      blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input: inputObj });
    }
    return blocks;
  }
  const atts = Array.isArray(m?.attachments) ? m.attachments.filter((a) => a?.base64 || a?.dataUrl) : [];
  if (!atts.length) return text;
  const blocks = atts.map((a) => {
    let mediaType = a.mime || 'image/png';
    let b64 = a.base64 || '';
    if (!b64 && a.dataUrl) {
      const match = /^data:([^;]+);base64,(.+)$/.exec(a.dataUrl);
      if (match) { mediaType = match[1]; b64 = match[2]; }
    }
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } };
  });
  if (text) blocks.push({ type: 'text', text });
  return blocks;
}

function appendTextToAnthropicContent(curContent, extraText) {
  if (!extraText) return curContent;
  if (typeof curContent === 'string') return `${curContent}\n\n${extraText}`;
  if (Array.isArray(curContent)) {
    const cloned = [...curContent];
    const lastTextIdx = cloned.findLastIndex((b) => b.type === 'text');
    if (lastTextIdx >= 0) {
      cloned[lastTextIdx] = { ...cloned[lastTextIdx], text: `${cloned[lastTextIdx].text}\n\n${extraText}` };
    } else {
      cloned.push({ type: 'text', text: extraText });
    }
    return cloned;
  }
  return extraText;
}

function prependTextToAnthropicContent(extraText, curContent) {
  if (!extraText) return curContent;
  if (typeof curContent === 'string') return `${extraText}\n\n${curContent}`;
  if (Array.isArray(curContent)) return [{ type: 'text', text: extraText }, ...curContent];
  return extraText;
}

/** 把统一 messages 拆成 Anthropic 的 { system, messages }。 */
export function toAnthropicMessages(messages = [], { promptCache = false } = {}) {
  const pushOrMerge = (out, role, content) => {
    const hasStructured = Array.isArray(content);
    if (out.length && out[out.length - 1].role === role) {
      if (typeof out[out.length - 1].content === 'string' && !hasStructured) {
        out[out.length - 1].content += `\n\n${content}`;
      } else {
        const prev = Array.isArray(out[out.length - 1].content)
          ? out[out.length - 1].content
          : [{ type: 'text', text: out[out.length - 1].content }];
        const next = hasStructured ? content : [{ type: 'text', text: content }];
        out[out.length - 1].content = [...prev, ...next];
      }
    } else {
      out.push({ role, content });
    }
  };

  if (!promptCache) {
    const systemParts = [];
    const out = [];
    for (const m of messages) {
      const content = buildAnthropicContent(m);
      if (!content || (Array.isArray(content) && !content.length)) continue;
      if (m.role === 'system') { systemParts.push(String(m.content ?? '')); continue; }
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      pushOrMerge(out, role, content);
    }
    return { system: systemParts.join('\n\n'), messages: out };
  }

  const leadingSystem = [];
  const tailSystem = [];
  const out = [];
  let seenTurn = false;
  for (const m of messages) {
    const content = buildAnthropicContent(m);
    if (!content || (Array.isArray(content) && !content.length)) continue;
    if (m.role === 'system') {
      if (!seenTurn) leadingSystem.push(String(m.content ?? ''));
      else tailSystem.push(String(m.content ?? ''));
      continue;
    }
    seenTurn = true;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    pushOrMerge(out, role, content);
  }

  let tailMutatedIdx = -1;
  if (tailSystem.length) {
    const tailText = tailSystem.join('\n\n');
    const last = out.at(-1);
    if (last && last.role === 'user') {
      last.content = prependTextToAnthropicContent(tailText, last.content);
      tailMutatedIdx = out.length - 1;
    } else if (last && last.role === 'assistant') {
      const lastUserIdx = out.findLastIndex((m) => m.role === 'user');
      if (lastUserIdx >= 0) {
        out[lastUserIdx].content = appendTextToAnthropicContent(out[lastUserIdx].content, tailText);
        tailMutatedIdx = lastUserIdx;
      } else {
        out.splice(out.length - 1, 0, { role: 'user', content: tailText });
        tailMutatedIdx = out.length - 2;
      }
    } else {
      out.push({ role: 'user', content: tailText });
      tailMutatedIdx = out.length - 1;
    }
  }

  const systemText = leadingSystem.join('\n\n');
  const system = systemText
    ? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }]
    : '';

  let anchorIdx = out.length >= 2 && (out.at(-1).role === 'user' || out.at(-1).role === 'assistant')
    ? out.length - 2
    : -1;
  // prefill 模式下若 out[length - 2] 刚并入了每轮变化的 tailSystem，就把缓存断点前移到上一条稳定轮次，防止前缀缓存失效
  if (anchorIdx >= 1 && anchorIdx === tailMutatedIdx) {
    anchorIdx -= 1;
  }
  const cachedMessages = out.map((m, i) => {
    if (i !== anchorIdx) return m;
    if (Array.isArray(m.content)) {
      const cloned = [...m.content];
      if (cloned.length) cloned[cloned.length - 1] = { ...cloned[cloned.length - 1], cache_control: { type: 'ephemeral' } };
      return { role: m.role, content: cloned };
    }
    return { role: m.role, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] };
  });

  return { system, messages: cachedMessages };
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
      case 'content_block_start':
        if (obj.content_block?.type === 'tool_use') {
          state.toolBlocks.set(obj.index, {
            id: obj.content_block.id || `call_${obj.index}`,
            type: 'function',
            function: { name: obj.content_block.name || '', arguments: '' },
          });
        }
        break;
      case 'content_block_delta':
        if (obj.delta?.type === 'text_delta') out.push({ type: 'delta', text: obj.delta.text });
        else if (obj.delta?.type === 'thinking_delta') out.push({ type: 'reasoning', text: obj.delta.thinking });
        else if (obj.delta?.type === 'input_json_delta' && state.toolBlocks.has(obj.index)) {
          state.toolBlocks.get(obj.index).function.arguments += obj.delta.partial_json ?? '';
        }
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
    tools,
    signal,
    extra = {},
    headers = {},
    promptCache = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 180_000,
  } = opts ?? {};

  const usableKey = isPlaceholderKey(apiKey) ? '' : apiKey;
  if (!usableKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key（Anthropic 用 x-api-key）');
  const { system, messages: msgs } = toAnthropicMessages(messages, { promptCache });
  if (!msgs.length) throw new ProviderError('messages 不能为空');

  const toolDefs = Array.isArray(tools) && tools.length
    ? tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      input_schema: t.parameters ?? { type: 'object', properties: {} },
    }))
    : null;

  const url = `${String(baseUrl).replace(/\/+$/, '')}/messages`;
  const body = {
    model,
    max_tokens: maxTokens,
    messages: msgs,
    temperature,
    stream: true,
    ...(system ? { system } : {}),
    ...(toolDefs ? { tools: toolDefs } : {}),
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
        apiKey: usableKey,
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
  const state = { data: [], finishReason: null, toolBlocks: new Map() };
  let buf = '';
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
      const pending = [];
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        const evs = sseEventsFor(line, state);
        if (evs) pending.push(...evs);
      }
      for (const ev of pending) {
        if (ev.type === 'delta') {
          splitter.feed(ev.text);
          for (const outEv of pendingOut.splice(0, pendingOut.length)) yield outEv;
        } else {
          yield ev;
        }
      }
    }
    if (state.data.length) {
      for (const ev of sseEventsFor('', state) ?? []) {
        if (ev.type === 'delta') splitter.feed(ev.text);
        else yield ev;
      }
    }
    splitter.flush();
    for (const outEv of pendingOut.splice(0, pendingOut.length)) yield outEv;
    if (state.toolBlocks.size) {
      const calls = [...state.toolBlocks.values()].filter((c) => c.function?.name);
      if (calls.length) yield { type: 'tool_calls', calls };
    }
    const fr = state.finishReason ?? 'end_turn';
    yield { type: 'done', finishReason: fr, truncated: fr === 'max_tokens' };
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
  const usableKey = isPlaceholderKey(apiKey) ? '' : apiKey;
  if (!usableKey && !hasAuthHeader(headers)) throw new ProviderError('缺少 API key');

  const { system, messages: msgs } = toAnthropicMessages(messages);
  const url = `${String(baseUrl).replace(/\/+$/, '')}/messages`;
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const composite = signal && timeout && AbortSignal.any ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: buildHeaders({
      provider: 'anthropic',
      apiKey: usableKey,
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
