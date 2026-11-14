// 入口：起本地服务。
//
//   node src/server.js            → http://127.0.0.1:8787
//   PORT=9000 node src/server.js
//
// 单用户本地服务，绑定 127.0.0.1，不做鉴权。
import { openLibrary } from './service/library.js';
import { start } from './server/app.js';

// --fake：不配 key 也能跑通界面（provider 换成内置假模型）
if (process.argv.includes('--fake')) process.env.CAVEDUCK_PROVIDER = 'fake';

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';

const library = openLibrary({
  dataDir: process.env.CAVEDUCK_DATA || undefined,
});

const { url } = await start({ port, host, library });

console.log(`caveduck-platform · ${url}`);
console.log(`数据库: ${library.store.file}`);
console.log(`卡库:   ${library.dataDir}`);
console.log(`已有卡: ${library.list().length} 张`);

const shutdown = (signal) => {
  console.log(`\n收到 ${signal}，关闭中…`);
  library.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
