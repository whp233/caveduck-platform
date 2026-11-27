const fs = require('fs');
const s = fs.readFileSync(process.argv[2], 'utf8');
const start = s.indexOf('{"formats"');
let d = 0, inStr = false, esc = false, end = -1;
for (let i = start; i < s.length; i++) {
  const c = s[i];
  if (inStr) {
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') inStr = false;
    continue;
  }
  if (c === '"') inStr = true;
  else if (c === '{') d++;
  else if (c === '}') { d--; if (d === 0) { end = i; break; } }
}
console.log('start', start, 'end', end, 'len', end - start + 1);
const t = s.slice(start, end + 1);
try {
  const j = JSON.parse(t);
  console.log('OK sections', Object.keys(j.messages).length);
  fs.writeFileSync(process.argv[3], JSON.stringify(j, null, 1));
} catch (e) {
  console.log('ERR', e.message);
  const m = /position (\d+)/.exec(e.message);
  if (m) console.log(JSON.stringify(t.slice(+m[1] - 150, +m[1] + 80)));
}
