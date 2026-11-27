const fs = require('fs');
const j = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const m = j.messages;
const lines = [];
function walk(o, p, d) {
  for (const k of Object.keys(o)) {
    const v = o[k], np = p ? p + '.' + k : k;
    if (v && typeof v === 'object') { lines.push('  '.repeat(d) + np + '/'); walk(v, np, d + 1); }
    else lines.push('  '.repeat(d) + np + ' = ' + String(v).replace(/\n/g, ' ⏎ ').slice(0, 200));
  }
}
walk(m, '', 0);
fs.writeFileSync(process.argv[3], lines.join('\n'));
console.log('lines', lines.length, 'sections', Object.keys(m).join(' '));
