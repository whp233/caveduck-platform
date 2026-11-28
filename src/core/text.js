// 文本安全与流式思考分流工具（移植自 tavern-home/src/shared/text.ts 与占位 key 检测）。

/**
 * 识别常见模板占位 key（例如 run.bat 生成的 `put-your-openai-key-here`、`sk-...`、`your-api-key`），
 * 避免被误当成「已配真实凭据」。
 */
export function isPlaceholderKey(raw = '') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return true;
  if (/^put[-_]?your[-_].*here$/.test(s)) return true;
  if (/^(your[-_]?api[-_]?key|replace[-_]?me|changeme)$/i.test(s)) return true;
  return false;
}

/** 剥离孤立 UTF-16 代理项，防止序列化/SQLite/前端出现非法字符。 */
export function scrubLoneSurrogates(s = '') {
  const str = String(s ?? '');
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) {
        out += str[i] + str[i + 1];
        i++;
      }
    } else if (!(c >= 0xdc00 && c <= 0xdfff)) {
      out += str[i];
    }
  }
  return out;
}

function longestPrefixOverlap(s, tags) {
  let keep = 0;
  for (const tag of tags) {
    const max = Math.min(s.length, tag.length - 1);
    for (let k = max; k > keep; k--) {
      if (s.endsWith(tag.slice(0, k))) { keep = k; break; }
    }
  }
  return keep;
}

/**
 * 流式字面 `<thinking>...</thinking>` / `<think>...</think>` 分流器：
 * 即使 OpenAI 中转把思考过程包在文本流里，也能按标签跨 chunk 实时拆成 reasoning 通道。
 */
export function createLiteralThinkingSplitter(onText, onThinking) {
  const OPEN_TAGS = ['<thinking>', '<think>'];
  const CLOSE_TAGS = ['</thinking>', '</think>'];
  let buf = '';
  let depth = 0;
  let closeTag = '</thinking>';

  const findEarliest = (str, candidates) => {
    let bestIdx = -1;
    let bestTag = '';
    for (const tag of candidates) {
      const idx = str.indexOf(tag);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestTag = tag;
      }
    }
    return bestIdx >= 0 ? { idx: bestIdx, tag: bestTag } : null;
  };

  const feed = (chunk) => {
    if (!chunk) return;
    buf += String(chunk);
    while (buf) {
      if (depth === 0) {
        const hit = findEarliest(buf, OPEN_TAGS);
        if (hit) {
          if (hit.idx > 0) onText(buf.slice(0, hit.idx));
          buf = buf.slice(hit.idx + hit.tag.length);
          depth = 1;
          closeTag = hit.tag === '<think>' ? '</think>' : '</thinking>';
          continue;
        }
        const keep = longestPrefixOverlap(buf, OPEN_TAGS);
        const safeLen = buf.length - keep;
        if (safeLen > 0) onText(buf.slice(0, safeLen));
        buf = buf.slice(safeLen);
        return;
      }

      const hitOpen = findEarliest(buf, OPEN_TAGS);
      const hitClose = findEarliest(buf, [closeTag, ...CLOSE_TAGS]);
      if (hitOpen && (!hitClose || hitOpen.idx < hitClose.idx)) {
        if (hitOpen.idx > 0) onThinking(buf.slice(0, hitOpen.idx));
        buf = buf.slice(hitOpen.idx + hitOpen.tag.length);
        depth++;
        continue;
      }
      if (hitClose) {
        if (hitClose.idx > 0) onThinking(buf.slice(0, hitClose.idx));
        buf = buf.slice(hitClose.idx + hitClose.tag.length);
        depth = Math.max(0, depth - 1);
        continue;
      }
      const keep = longestPrefixOverlap(buf, [...OPEN_TAGS, ...CLOSE_TAGS]);
      const safeLen = buf.length - keep;
      if (safeLen > 0) onThinking(buf.slice(0, safeLen));
      buf = buf.slice(safeLen);
      return;
    }
  };

  const flush = () => {
    const rest = buf;
    buf = '';
    if (!rest) return;
    if (depth > 0) onThinking(rest);
    else onText(rest);
  };

  return { feed, flush };
}
