// 从 flight 文本中找出包含某标记的最外层 JSON 对象，落盘为 .json
const fs = require('fs');
const [,, file, marker, outfile] = process.argv;
const s = fs.readFileSync(file, 'utf8');
const idx = s.indexOf(marker);
if (idx < 0) { console.error('marker not found'); process.exit(1); }
// 向前找到最近的 '{' 起点
let start = s.lastIndexOf('{', idx);
// 用括号平衡向后扫（尊重字符串与转义）
function scan(from) {
  let depth = 0, inStr = false, esc = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}
// 向前扩到既包含标记又不是片段：逐步向左找更外层 '{'
let best = null;
let pos = start;
while (pos > 0 && (idx - pos) < 4000000) {
  const end = scan(pos);
  if (end > idx) { best = [pos, end]; }
  const prev = s.lastIndexOf('{', pos - 1);
  if (prev < 0 || prev === pos) break;
  pos = prev;
  if (end > 0 && idx - pos > 3000000) break;
}
if (!best) { console.error('no object'); process.exit(1); }
const txt = s.slice(best[0], best[1] + 1);
fs.writeFileSync(outfile, txt);
console.log('wrote', txt.length, 'bytes from', best[0], 'to', best[1]);
