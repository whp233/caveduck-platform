// 对 flight 文本做一层 JSON 字符串反转义，然后抽取 messages 对象
const fs = require('fs');
const [,, inFile, outFile] = process.argv;
let s = fs.readFileSync(inFile, 'utf8');
// 单遍反转义（严格 JSON 转义语义）
{
  let o = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') { o += c; continue; }
    const n = s[i + 1];
    if (n === '"') { o += '"'; i++; }
    else if (n === '\\') { o += '\\'; i++; }
    else if (n === '/') { o += '/'; i++; }
    else if (n === 'n') { o += '\n'; i++; }
    else if (n === 'r') { o += '\r'; i++; }
    else if (n === 't') { o += '\t'; i++; }
    else if (n === 'b') { o += '\b'; i++; }
    else if (n === 'f') { o += '\f'; i++; }
    else if (n === 'u') { o += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)); i += 5; }
    else { o += c; }
  }
  s = o;
}
// 定位 {"formats" 开始的对象并平衡扫描
const start = s.indexOf('{"formats"');
if (start < 0) { console.error('no start'); process.exit(1); }
let depth = 0, inStr = false, esc = false, end = -1;
for (let i = start; i < s.length; i++) {
  const c = s[i];
  if (inStr) {
    if (esc) esc = false;
    else if (c === '\\') esc = true;
    else if (c === '"') inStr = false;
    continue;
  }
  if (c === '"') inStr = true;
  else if (c === '{') depth++;
  else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
}
console.log('start', start, 'end', end, 'len', end - start + 1);
const objText = s.slice(start, end + 1);
fs.writeFileSync(outFile, objText);
try {
  const j = JSON.parse(objText);
  console.log('parsed OK; sections:', Object.keys(j.messages || {}).length);
  fs.writeFileSync(outFile.replace(/\.json$/, '.pretty.json'), JSON.stringify(j, null, 1));
} catch (e) {
  console.log('parse error:', e.message);
  const m = /position (\d+)/.exec(e.message);
  if (m) { const p = +m[1]; console.log(JSON.stringify(objText.slice(p - 200, p + 120))); }
}
