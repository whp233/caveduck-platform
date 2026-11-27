// 提取 Next.js flight 数据（self.__next_f.push 流），输出为可读文本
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
  } catch (e) { out += '\n/*parse err*/' + m[1].slice(0, 200) + '\n'; }
}
// flight 里长字符串用 <id>:T<hexlen>, 行内以 \n 分隔
out = out.replace(/\\n/g, '\n').replace(/\\"/g, '"');
fs.writeFileSync(path + '.flight.txt', out);
console.log('flight bytes:', out.length);
// 顺便抽脚本 src
const srcs = [...html.matchAll(/src="([^"]+_next\/static[^"]+)"/g)].map(x => x[1]);
fs.writeFileSync(path + '.scripts.txt', [...new Set(srcs)].join('\n'));
console.log('scripts:', new Set(srcs).size);
const apis = [...html.matchAll(/\/api\/[a-zA-Z0-9_\-\/\[\]?=%.&{}]+/g)].map(x => x[0]);
fs.writeFileSync(path + '.apis.txt', [...new Set(apis)].join('\n'));
console.log('api strings in html:', new Set(apis).size);
