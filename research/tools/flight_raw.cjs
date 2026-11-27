// 提取 Next.js flight 文本，不做额外反转义（JSON.parse 已完成一层），保留原始转义
const fs = require('fs');
const path = process.argv[2];
const html = fs.readFileSync(path, 'utf8');
const re = /self\.__next_f\.push\((\[.*?\])\)<\/script>/gs;
let out = '';
let m;
while ((m = re.exec(html))) {
  try {
    const arr = JSON.parse(m[1]);
    if (typeof arr[1] === 'string') out += arr[1];
  } catch (e) {}
}
fs.writeFileSync(path + '.raw_flight.txt', out);
console.log('raw flight bytes:', out.length);
const i = out.indexOf('tokenBreakdown');
console.log('ctx:', JSON.stringify(out.slice(i - 120, i + 60)));
