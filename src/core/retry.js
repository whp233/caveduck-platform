// 生成失败自动重生成策略（移植自 tavern-home/src/core/generationRetry.ts）。
//
// 约束：
//   1. 自动重试有硬上限（默认 ≤2 次），绝不无限循环烧 token；
//   2. 只重放瞬时故障（429/5xx、网络、超时、协议/空回），配置错/中止/长度截断不重试；
//   3. 只在尚未向客户端吐出正文时重试，避免半截回复重复。

export const RETRYABLE_KINDS = new Set(['http', 'timeout', 'fetch', 'protocol', 'empty']);

export const DEFAULT_RETRY_POLICY = {
  maxRetries: 2,
  baseDelayMs: 800,
  maxDelayMs: 8000,
  retryable: RETRYABLE_KINDS,
};

/** 从抛出的 Error 归纳故障类型。 */
export function classifyError(err, { aborted = false } = {}) {
  if (aborted || err?.name === 'AbortError' || /中止/.test(err?.message ?? '')) return 'aborted';
  const status = Number(err?.status ?? 0);
  if (status === 400 || status === 401 || status === 403 || status === 404) return 'config';
  if (/缺少 API key|未知 provider/.test(err?.message ?? '')) return 'config';
  if (status === 429 || (status >= 500 && status <= 599)) return 'http';
  if (/timeout|timed out|ETIMEDOUT/i.test(err?.message ?? '')) return 'timeout';
  if (/ECONNRESET|ENOTFOUND|ECONNREFUSED|连不上|fetch failed/i.test(err?.message ?? '')) return 'fetch';
  if (/SSE|JSON|服务端没有返回流/i.test(err?.message ?? '')) return 'protocol';
  return 'unknown';
}

export function isRetryable(kind, policy = DEFAULT_RETRY_POLICY) {
  return policy.retryable.has(kind);
}

export function backoffDelayMs(attempt, policy = DEFAULT_RETRY_POLICY) {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(policy.maxDelayMs, Math.max(0, policy.baseDelayMs * Math.pow(2, n - 1)));
}

/**
 * 决策：本次失败是否自动重试。
 * @param {string} kind
 * @param {number} attempt 已失败次数（首次失败 = 1）
 */
export function decideRetry(kind, attempt, policy = DEFAULT_RETRY_POLICY) {
  if (!isRetryable(kind, policy)) {
    return { action: 'give_up', reason: `${kind} 不可自动重试` };
  }
  if (attempt >= 1 + Math.max(0, policy.maxRetries)) {
    return { action: 'give_up', reason: `已达自动重试上限 ${policy.maxRetries} 次` };
  }
  const delayMs = backoffDelayMs(attempt, policy);
  return {
    action: 'retry',
    delayMs,
    reason: `瞬时故障（${kind}），${Math.round(delayMs / 100) / 10}s 后第 ${attempt} 次重试`,
  };
}
