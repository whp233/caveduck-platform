// token 估算：不需要精确，需要「同一把尺」。
//
// 用途只有一个 —— 在发请求之前判断这一段塞不塞得进预算、该砍哪一段。
// 尺子按字符类别分开算（实测经验值，误差 ±20% 以内就够裁剪用）：
//   CJK（中日韩）  约 1.5 字 / token
//   ASCII          约 4 字符 / token
//   其他（emoji、全角标点、西里尔等） 约 2 字符 / token
// 服务端返回 usage 后可以用 calibrate() 校正一个全局系数。
export const CHARS_PER_TOKEN = {
  cjk: 1.5,
  ascii: 4,
  other: 2,
};

/** 每条消息的固定开销：role、分隔符、模板标记。 */
export const MESSAGE_OVERHEAD = 4;

const isCjk = (cp) => (
  (cp >= 0x3400 && cp <= 0x4dbf)      // CJK 扩展 A
  || (cp >= 0x4e00 && cp <= 0x9fff)   // CJK 基本区
  || (cp >= 0xf900 && cp <= 0xfaff)   // 兼容表意
  || (cp >= 0x3040 && cp <= 0x30ff)   // 假名
  || (cp >= 0xac00 && cp <= 0xd7af)   // 谚文
  || (cp >= 0x20000 && cp <= 0x2fa1f) // 扩展 B 及以后
);

/** 纯文本估算（不含消息开销）。 */
export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  let cjk = 0;
  let ascii = 0;
  let other = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (isCjk(cp)) cjk++;
    else if (cp < 0x80) ascii++;
    else other++;
  }
  const tokens = cjk / CHARS_PER_TOKEN.cjk
    + ascii / CHARS_PER_TOKEN.ascii
    + other / CHARS_PER_TOKEN.other;
  return Math.ceil(tokens);
}

function estimateAttachmentTokens(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return 0;
  let total = 0;
  for (const a of attachments) {
    if (!a || typeof a !== 'object') continue;
    if (a.textContent) total += estimateTokens(a.textContent);
    if (a.caption) total += estimateTokens(a.caption);
    const b64Len = a.base64 ? String(a.base64).length : (a.dataUrl ? String(a.dataUrl).length : 0);
    if (b64Len > 0) {
      const approxBytes = Math.floor((b64Len * 3) / 4);
      total += Math.min(1024, Math.max(256, Math.round(approxBytes / 1024) * 8));
    }
  }
  return total;
}

/** 一条消息（含角色开销与多模态附件开销）。 */
export function estimateMessage({ content = '', role = 'user', attachments = null } = {}) {
  return estimateTokens(content) + estimateAttachmentTokens(attachments) + MESSAGE_OVERHEAD + Math.ceil(role.length / 4);
}

/** 一组消息。 */
export function estimateMessages(messages = []) {
  return messages.reduce((n, m) => n + estimateMessage(m), 0);
}

/** 把一段文本截到不超过 n token（按字符比例近似，用于历史裁剪的兜底）。 */
export function truncateToTokens(text, maxTokens) {
  if (maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  // 先粗估字符数，再迭代收敛，避免逐字符循环的开销
  let ratio = estimateTokens(text) / Math.max(1, [...text].length);
  let chars = Math.max(1, Math.floor(maxTokens / ratio));
  let out = [...text].slice(0, chars).join('');
  for (let i = 0; i < 8 && estimateTokens(out) > maxTokens; i++) {
    chars = Math.max(1, Math.floor(chars * 0.9));
    out = [...text].slice(0, chars).join('');
  }
  return out;
}

/**
 * 用服务端返回的 usage 校正系数。
 * @returns {{ factor:number, samples:number }} factor > 1 表示我们低估了
 */
export function calibrate(samples) {
  const valid = samples.filter((s) => s.estimated > 0 && s.actual > 0);
  if (!valid.length) return { factor: 1, samples: 0 };
  const factor = valid.reduce((sum, s) => sum + s.actual / s.estimated, 0) / valid.length;
  return { factor: Math.round(factor * 1000) / 1000, samples: valid.length };
}

/** 带校正系数的估算（系数来自 settings，默认 1）。 */
export function estimateWithFactor(text, factor = 1) {
  return Math.ceil(estimateTokens(text) * factor);
}
