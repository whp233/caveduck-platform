// 决策模型客户端（System One 协议）。
//
// 为什么不走 /chat/completions：
//   gemini-decision-1 / gpt-6-luna-decision / jev-1.14 这类模型的 output 模态是
//   "decision"，用聊天协议请求会得到 400 ModelProtocolUnsupported（已实测）。
//   它们只认 System One：POST {base}/systemone，body 里是 state + questions，
//   回的是带概率的 typed answer。
//
// 端点推导（实测）：
//   聊天 base  https://opencode.ai/inference/go/openai/v1
//   -> 决策 base https://opencode.ai/inference/go/systemone/v1
//   -> 请求 URL   .../systemone
//
// 兼容：任何自建/第三方 System One host 只要给出 base（带不带 /systemone 都行）
// 都能用；不做协议猜测，失败就往上抛，由调用方退回启发式。
import { ProviderError } from './openai.js';
import { buildHeaders } from './auth.js';

const trim = (s) => String(s ?? '').trim().replace(/\/+$/, '');

/** 聊天 base -> 决策 base。认 /openai/ 段；认不出来就原样返回。 */
export function deriveDecisionBase(chatBaseUrl) {
  const base = trim(chatBaseUrl);
  if (!base) return '';
  if (/\/openai\/v\d+$/i.test(base)) return base.replace(/\/openai\/(v\d+)$/i, '/systemone/$1');
  if (/\/openai$/i.test(base)) return base.replace(/\/openai$/i, '/systemone');
  return base;
}

/** 决策 base -> 真正要 POST 的 URL。 */
export function systemOneEndpoint(baseUrl) {
  const base = trim(baseUrl);
  if (!base) return '';
  if (/\/systemone$/i.test(base)) return base;
  if (/\/systemone\/v\d+$/i.test(base)) return `${base}/systemone`;
  return `${base}/systemone`;
}

export class DecisionError extends Error {
  constructor(message, { status = 0, body = '', url = '' } = {}) {
    super(message);
    this.name = 'DecisionError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

/**
 * 统一的题目描述。
 * @typedef {{name:string, type:'predicate'|'choice'|'score',
 *   instructions:string, criteria?:{true?:string,false?:string},
 *   choices?:Array<{value:string, description?:string}>,
 *   levels?:Array<{label:string, description?:string}>}} DecisionQuestion
 */

/** 题目数组 -> System One 的 questions 对象（按协议要 map）。 */
export function encodeQuestions(questions = []) {
  const out = {};
  for (const q of questions) {
    if (!q?.name) throw new DecisionError('每道题都要有 name');
    if (out[q.name]) throw new DecisionError(`题目 name 重复：${q.name}`);
    if (q.type === 'predicate') {
      out[q.name] = {
        type: 'noul',
        instructions: String(q.instructions ?? ''),
        ...(q.criteria ? { criteria: { ...q.criteria } } : {}),
      };
    } else if (q.type === 'choice') {
      const choices = Array.isArray(q.choices) ? q.choices : [];
      if (!choices.length) throw new DecisionError(`choice 题 ${q.name} 没有选项`);
      out[q.name] = {
        type: 'choice',
        instructions: String(q.instructions ?? ''),
        criteria: Object.fromEntries(choices.map((c) => [String(c.value), c.description ?? null])),
      };
    } else if (q.type === 'score') {
      const levels = Array.isArray(q.levels) ? q.levels : [];
      if (!levels.length) throw new DecisionError(`score 题 ${q.name} 没有档位`);
      out[q.name] = {
        type: 'score',
        instructions: String(q.instructions ?? ''),
        criteria: levels.map((l) => (l.description ? `${l.label}: ${l.description}` : String(l.label))),
      };
    } else {
      throw new DecisionError(`未知题型：${q.type}`);
    }
  }
  return out;
}

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

/**
 * 把服务端 answer 归一成前端/服务层好用的形状。
 * predicate -> {type, probability}
 * choice    -> {type, value, probabilities:[{value,probability}], confidence}
 * score     -> {type, score, level, value, probabilities, confidence}
 */
export function decodeAnswer(question, answer) {
  if (!answer || typeof answer !== 'object') {
    return { name: question.name, type: 'error', reason: 'empty' };
  }
  if (answer.type === 'refusal') {
    return { name: question.name, type: 'error', reason: 'refusal', message: answer.message ?? '' };
  }
  if (answer.type === 'noul' || question.type === 'predicate') {
    return { name: question.name, type: 'predicate', probability: clamp01(answer.noul ?? answer.probability ?? 0) };
  }
  if (question.type === 'choice') {
    const values = question.choices.map((c) => String(c.value));
    const probs = Object.entries(answer.probabilities ?? {})
      .map(([k, p]) => ({ value: values.includes(k) ? k : k, probability: clamp01(p) }))
      .sort((a, b) => b.probability - a.probability);
    const rawValue = answer.choice ?? probs[0]?.value ?? '';
    return {
      name: question.name,
      type: 'choice',
      value: rawValue,
      probabilities: probs,
      confidence: clamp01(answer.confidence ?? probs[0]?.probability ?? 0),
    };
  }
  // score：Gemini 会回小数（0.34 / 1.7），按最接近的档位取整，原始分留着
  const levels = question.levels ?? [];
  const raw = Number(answer.score);
  const score = Number.isFinite(raw) ? Math.min(levels.length - 1, Math.max(0, Math.round(raw))) : 0;
  return {
    name: question.name,
    type: 'score',
    score: Number.isFinite(raw) ? raw : score,
    level: score,
    value: levels[score]?.label ?? String(score),
    probabilities: Object.entries(answer.probabilities ?? {})
      .map(([k, p]) => ({ level: Number(k), label: levels[Number(k)]?.label ?? k, probability: clamp01(p) }))
      .sort((a, b) => a.level - b.level),
    confidence: clamp01(answer.confidence ?? 0),
  };
}

/**
 * 发一次决策请求。
 * @param {{baseUrl:string, apiKey?:string, headers?:object, model:string,
 *          state:any, questions:DecisionQuestion[], fetchImpl?:Function,
 *          timeoutMs?:number, signal?:AbortSignal, providerOptions?:object}} opts
 */
export async function decide({
  baseUrl, apiKey = '', headers = {}, model, state, questions = [],
  fetchImpl = globalThis.fetch, timeoutMs = 12_000, signal = null, providerOptions = {},
} = {}) {
  const url = systemOneEndpoint(baseUrl);
  if (!url) throw new DecisionError('没有配置决策模型地址（decisionBaseUrl / baseUrl 都为空）');
  if (!model) throw new DecisionError('没有配置决策模型名（decisionModel 为空）');
  if (!questions.length) throw new DecisionError('decide() 需要至少一道题');

  const encoded = encodeQuestions(questions);
  const body = {
    ...providerOptions,
    model,
    state: typeof state === 'string' ? state : JSON.stringify(state ?? {}),
    questions: encoded,
  };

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
      body: JSON.stringify(body),
      signal: timeout,
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new DecisionError(`决策请求超时（${Math.round(timeoutMs / 1000)}s）：${url}`, { url });
    }
    throw new DecisionError(`连不上决策接口 ${url}：${err.message}`, { url });
  }

  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = raw.slice(0, 300);
    try {
      const j = JSON.parse(raw);
      detail = j?.error?.message ?? j?.message ?? detail;
    } catch { /* 原样 */ }
    throw new DecisionError(`决策接口 HTTP ${res.status}：${detail}`, { status: res.status, body: raw, url });
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new DecisionError('决策接口返回的不是 JSON', { body: raw.slice(0, 200), url });
  }

  const answersRaw = json?.answers ?? {};
  const answers = {};
  for (const q of questions) {
    answers[q.name] = decodeAnswer(q, answersRaw[q.name]);
  }
  const missing = questions.filter((q) => answersRaw[q.name] === undefined).map((q) => q.name);
  if (missing.length) {
    throw new DecisionError(`决策接口少回了题目：${missing.join(', ')}`, { body: raw, url });
  }

  return {
    model: String(json?.model ?? model),
    answers,
    usage: json?.usage ?? null,
    url,
  };
}

export { ProviderError };
