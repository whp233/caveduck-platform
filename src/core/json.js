// 容错 JSON 提取：解析 LLM 返回或 ```state/json 代码块，支持闭合截断修复。

export const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 把尾部被流式/长度截断的 JSON 字符串补齐未闭合的引号与括号。 */
export function repairTruncatedJson(s) {
  const stack = [];
  let inStr = false;
  let esc = false;
  for (const ch of String(s ?? '')) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = String(s ?? '').replace(/[\s,]+$/, '');
  if (inStr) out += '"';
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i] === '{' ? '}' : ']';
  return out;
}

/** 尝试解析单个 JSON 对象（失败时尝试一次截断修复）。 */
export function tryParseJsonObject(s) {
  const raw = String(s ?? '').trim();
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return isPlainObject(v) ? v : null;
  } catch {
    const repaired = repairTruncatedJson(raw);
    if (repaired === raw) return null;
    try {
      const v = JSON.parse(repaired);
      return isPlainObject(v) ? v : null;
    } catch {
      return null;
    }
  }
}

/** 从一段文本里抽出首个合法 JSON 对象（优先 ```json/state 代码块，再回落到最外层花括号）。 */
export function extractJsonObject(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const direct = tryParseJsonObject(t);
  if (direct) return direct;

  const fenced = /```(?:json|state)?[ \t]*\r?\n([\s\S]*?)```/i.exec(t);
  if (fenced) {
    const obj = tryParseJsonObject(fenced[1].trim());
    if (obj) return obj;
  }
  const openFenced = /```(?:json|state)?[ \t]*\r?\n([\s\S]*)$/i.exec(t);
  if (openFenced) {
    const obj = tryParseJsonObject(openFenced[1].trim());
    if (obj) return obj;
  }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return tryParseJsonObject(t.slice(start, end + 1));
  if (start >= 0) return tryParseJsonObject(t.slice(start));
  return null;
}
