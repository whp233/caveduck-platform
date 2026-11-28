// 入口：起本地服务。
//
//   node src/server.js            → http://127.0.0.1:8787
//   node src/server.js --fake     → 演示模式：只有在本机没存过 provider 时才默认用假模型
//   PORT=9000 node src/server.js
//
// 单用户本地服务，绑定 127.0.0.1，不做鉴权。
import { openLibrary } from './service/library.js';
import { start } from './server/app.js';
import { loadSettings, runtimeSettings, hasKey } from './service/settings.js';
import { hasAuthHeader } from './providers/auth.js';

// --fake 不再改环境变量：环境变量会盖住用户后来在界面上存的值，
// 表现就是「填了 key 却还在用本地假模型」。改成把 demo 传下去，由设置层当最低优先级。
const demo = process.argv.includes('--fake');

function argPort() {
  const idx = process.argv.indexOf('--port');
  if (idx >= 0 && process.argv[idx + 1]) return Number(process.argv[idx + 1]);
  const eq = process.argv.find((a) => a.startsWith('--port='));
  return eq ? Number(eq.slice(7)) : null;
}

const explicitPort = Number(process.env.PORT || argPort() || 0);
const basePort = explicitPort || 8787;
const host = process.env.HOST || '127.0.0.1';

const library = openLibrary({
  dataDir: process.env.CAVEDUCK_DATA || undefined,
});

async function startWithFallback() {
  const maxTry = explicitPort ? 1 : 12;
  for (let i = 0; i < maxTry; i++) {
    const port = basePort + i;
    try {
      return await start({ port, host, library, demo });
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && i + 1 < maxTry) {
        console.warn(`端口 ${port} 已被占用，自动尝试 ${port + 1}…`);
        continue;
      }
      throw err;
    }
  }
}

const { url } = await startWithFallback();

// 启动时把「到底在跟谁说话」打出来。这几行就是为了不让配置问题再隐身。
const s = runtimeSettings(loadSettings({ dataDir: library.dataDir, demo }));
const where = s.provider === 'fake' ? '内置假模型（不联网）' : `${s.provider} · ${s.model || '(默认模型)'}`;
const target = s.provider === 'fake' ? '' : ` · ${s.baseUrl || '(默认地址)'}`;
const auth = hasKey(s) ? '有 key' : hasAuthHeader(s.headers) ? 'key 在请求头里' : '没有 key';
console.log(`caveduck-platform · ${url}`);
console.log(`模型:   ${where}${target} · ${auth}`);
if (s.provider !== 'fake' && auth === '没有 key') {
  console.log('         ↳ 还没配 key：点界面右上角「模型」填上，或设 CAVEDUCK_API_KEY。');
}
for (const note of s.notes ?? []) console.log(`提示:   ${note}`);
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
