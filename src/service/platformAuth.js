// 三平台自有账号凭据库（Cookie / Bearer Token），按 dataDir 隔离存放于本机 data/platform-auth.json。
//
// 安全约束：
//   1. 仅单用户本地回环服务使用；文件已加入 .gitignore，永不提交到仓库。
//   2. GET 接口仅返回打码后的状态与更新时间，绝不向前端回传明文 Cookie / Token。
import fs from 'node:fs';
import path from 'node:path';

export const PLATFORMS = /** @type {const} */ (['caveduck', 'eden', 'dzmm']);

export function normalizePlatform(raw = '') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'caveduck' || s.startsWith('caveduck-')) return 'caveduck';
  if (s === 'eden' || s.startsWith('eden-')) return 'eden';
  if (s === 'dzmm' || s.startsWith('dzmm-')) return 'dzmm';
  return '';
}

export function platformAuthPath(dataDir) {
  return path.join(dataDir, 'platform-auth.json');
}

function emptyStore() {
  return {
    caveduck: { cookie: '', token: '', updatedAt: null },
    eden: { cookie: '', token: '', updatedAt: null },
    dzmm: { cookie: '', token: '', updatedAt: null },
  };
}

export function loadPlatformAuth(dataDir) {
  const store = emptyStore();
  if (!dataDir) return store;
  try {
    const parsed = JSON.parse(fs.readFileSync(platformAuthPath(dataDir), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      for (const p of PLATFORMS) {
        const entry = parsed[p];
        if (entry && typeof entry === 'object') {
          store[p] = {
            cookie: typeof entry.cookie === 'string' ? entry.cookie.trim() : '',
            token: typeof entry.token === 'string' ? entry.token.trim() : '',
            updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : null,
          };
        }
      }
    }
  } catch { /* 尚无文件或损坏按空处理 */ }
  return store;
}

function maskSecret(s = '') {
  const raw = String(s ?? '').trim();
  if (!raw) return '';
  if (raw.length <= 10) return '已配置';
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

export function publicPlatformAuth(dataDir) {
  const store = loadPlatformAuth(dataDir);
  const out = {};
  for (const p of PLATFORMS) {
    const e = store[p];
    out[p] = {
      hasCookie: !!e.cookie,
      hasToken: !!e.token,
      hasAuth: !!(e.cookie || e.token),
      maskedCookie: maskSecret(e.cookie),
      maskedToken: maskSecret(e.token),
      updatedAt: e.updatedAt,
    };
  }
  return out;
}

export function savePlatformAuth(dataDir, patch = {}) {
  const platform = normalizePlatform(patch.platform);
  if (!platform) {
    throw Object.assign(new Error(`未知平台：${patch.platform ?? ''}（支持 caveduck / eden / dzmm）`), { status: 400 });
  }
  const store = loadPlatformAuth(dataDir);
  const cur = store[platform];
  if (patch.clear === true) {
    store[platform] = { cookie: '', token: '', updatedAt: null };
  } else {
    if (patch.cookie !== undefined) cur.cookie = String(patch.cookie ?? '').trim();
    if (patch.token !== undefined) cur.token = String(patch.token ?? '').trim();
    cur.updatedAt = (cur.cookie || cur.token) ? Date.now() : null;
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const file = platformAuthPath(dataDir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return publicPlatformAuth(dataDir);
}

/** 优先使用请求内临时传入的凭据；未传时自动读取本机已保存凭据。 */
export function resolvePlatformAuth(dataDir, platform, inline = {}) {
  const norm = normalizePlatform(platform);
  const inlineCookie = String(inline.cookie ?? '').trim();
  const inlineToken = String(inline.token ?? '').trim();
  if (inlineCookie || inlineToken) {
    return { cookie: inlineCookie, token: inlineToken, source: 'inline' };
  }
  if (!norm || !dataDir) return { cookie: '', token: '', source: 'none' };
  const saved = loadPlatformAuth(dataDir)[norm];
  if (saved && (saved.cookie || saved.token)) {
    return { cookie: saved.cookie, token: saved.token, source: 'saved' };
  }
  return { cookie: '', token: '', source: 'none' };
}
