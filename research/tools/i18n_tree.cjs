// 修复 flight 提取对象里的裸控制字符后 JSON.parse，输出各区段键树
const fs = require('fs');
const [,, file] = process.argv;
let s = fs.readFileSync(file, 'utf8');
// 逐字符：字符串内把裸 \n \r \t 转义
let out = '', inStr = false, esc = false;
for (let i = 0; i < s.length; i++) {
  const c = s[i];
  if (inStr) {
    if (esc) { out += c; esc = false; continue; }
    if (c === '\\') { out += c; esc = true; continue; }
    if (c === '"') { inStr = false; out += c; continue; }
    if (c === '\n') { out += '\\n'; continue; }
    if (c === '\r') { out += '\\r'; continue; }
    if (c === '\t') { out += '\\t'; continue; }
    out += c; continue;
  }
  if (c === '"') { inStr = true; }
  out += c;
}
const j = JSON.parse(out);
fs.writeFileSync(file.replace('.json', '.fixed.json'), JSON.stringify(j, null, 1));
const m = j.messages;
console.log('locale', j.locale, 'sections', Object.keys(m).length);
const lines = [];
function walk(obj, path, depth) {
  for (const k of Object.keys(obj)) {
    const v = obj[k], p = path ? path + '.' + k : k;
    if (v && typeof v === 'object') { lines.push('  '.repeat(depth) + p + '/'); walk(v, p, depth + 1); }
    else lines.push('  '.repeat(depth) + p + ' = ' + String(v).slice(0, 80).replace(/\n/g, ' ⏎ '));
  }
}
walk(m, '', 0);
fs.writeFileSync(file.replace('.json', '.tree.txt'), lines.join('\n'));
console.log('tree lines', lines.length);
