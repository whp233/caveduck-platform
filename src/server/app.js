// HTTP 层：node:http 手写路由，零依赖。
//
// 只做三件事：把请求翻译成 library 调用、把结果翻成 JSON、把 web/ 和 data/assets 当静态文件发。
// 绑定 127.0.0.1，本地单用户，不做鉴权（写在 docs/02-plan.md §2 的选型里）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { CardImportError } from '../core/cardio.js';
import {
  loadSettings, saveSettings, runtimeSettings, publicSettings,
  normalizeHeaders, hasHeaderAuth, SettingsError,
} from '../service/settings.js';
import { ChatService } from '../service/chat.js';
import { DeriveService } from '../service/derive.js';
import { PlatformPuller, PullError } from '../service/puller.js';
import { publicPlatformAuth, savePlatformAuth } from '../service/platformAuth.js';
import { importCaveduckTurns } from '../service/logImport.js';
import { exportChatJsonl, exportChatTxt, importChatJsonl } from '../service/chatIO.js';
import { exportBackupZip, restoreBackupZip } from '../service/backup.js';
import { handleLocalMcpRpc } from '../service/mcp.js';
import { BUILTIN_PROMPT_PRESETS, parsePromptPreset } from '../core/promptPresets.js';
import { isZip } from '../core/charx.js';
import * as extrasStore from '../store/extras.js';
import * as charsStore from '../store/characters.js';
import * as chatsStore from '../store/chats.js';
import * as messagesStore from '../store/messages.js';
import { listProviders, listModels, GATEWAYS } from '../providers/index.js';
import { embed, embeddingsEndpoint } from '../providers/embeddings.js';
import { deriveDecisionBase, systemOneEndpoint } from '../providers/decisions.js';
import { cosine } from '../core/vector.js';
import { WidgetError } from '../core/sections.js';
import { listPresets } from '../core/presets.js';
import { KNOB_CATALOG } from '../core/knobs.js';

const WEB_DIR = path.join(import.meta.dirname, '..', '..', 'web');
const MAX_BODY = 64 * 1024 * 1024;   // 带立绘的卡包可能几 MB，给到 64MB

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra });
}

function sendFile(res, file, { download = null, mime } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return sendError(res, 404, '文件不存在');
  }
  if (!stat.isFile()) return sendError(res, 404, '不是文件');
  const type = mime ?? STATIC_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const headers = { 'content-type': type, 'content-length': stat.size };
  if (download) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download)}`;
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
  return undefined;
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error(`请求体超过 ${limit} 字节`), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 8 * 1024 * 1024);
  if (!buf.length) return {};
  // 只收 application/json：跨站页面能发 text/plain 的「简单请求」而不触发预检，
  // 挡住它，等于顺手关掉一整类 CSRF。
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.includes('application/json')) {
    throw Object.assign(new Error('请求体必须是 application/json'), { status: 415 });
  }
  try {
    const value = JSON.parse(buf.toString('utf8'));
    // JSON 的 null / 数组不当对象用，直接当空体，免得下游 patch.provider 抛 TypeError
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (err) {
    throw Object.assign(new Error(`JSON 解析失败：${err.message}`), { status: 400 });
  }
}

/**
 * 把服务层的异步生成器接成 SSE。客户端断开 → AbortController → 服务层保存半截。
 * 返回 undefined 是为了让调用处直接 `return streamSse(...)`。
 */
async function streamSse(res, req, sourceOrFactory) {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.on('close', onClose);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const writeSse = (chunk) => {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  };
  writeSse(': connected\n\n');

  try {
    const source = typeof sourceOrFactory === 'function'
      ? sourceOrFactory(controller.signal)
      : sourceOrFactory;
    for await (const ev of source) {
      writeSse(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
  } catch (err) {
    writeSse(`event: error\ndata: ${JSON.stringify({ message: err?.message ?? '生成失败', status: err?.status ?? 0 })}\n\n`);
  } finally {
    res.off('close', onClose);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
  return undefined;
}

function isMaskedKey(v) {
  return typeof v === 'string' && v.includes('••');
}

/** Host 头是否本机回环（IPv4 / localhost / IPv6）。 */
function isLoopbackHost(hostHeader) {
  const host = String(hostHeader).replace(/:\d+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

/** 两个 baseUrl 是否指向同一个源（协议 + 主机 + 端口）。空地址按「同一个」处理。 */
function sameOrigin(a, b) {
  if (!a || !b) return true;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return String(a).replace(/\/+$/, '') === String(b).replace(/\/+$/, '');
  }
}

/** 统一的「安全地把 URL 路径映射到目录内文件」。 */
function safeJoin(root, urlPath) {
  const rel = decodeURIComponent(urlPath).replace(/^\/+/, '');
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

/**
 * @param {{library: import('../service/library.js').Library,
 *          chatService?: import('../service/chat.js').ChatService,
 *          webDir?: string}} opts
 */
export function createServer({ library, chatService, deriveService, puller: customPuller, demo = false, webDir = WEB_DIR } = {}) {
  if (!library) throw new Error('createServer 需要 library');
  const chats = chatService ?? new ChatService({ library, demo });
  const derive = deriveService ?? new DeriveService({
    library,
    demo,
    provider: chatService?._provider ?? null,
    settings: chatService?._settings ?? null,
  });
  const puller = customPuller ?? new PlatformPuller({ library, deriveService: derive });
  const dataDir = library.dataDir || path.join(import.meta.dirname, '..', '..', 'data');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname } = url;
    const method = req.method ?? 'GET';

    try {
      // Host 白名单：挡住 DNS rebinding —— 恶意页面把自己的域名解析到 127.0.0.1 后，
      // 浏览器仍会带 Host: evil.example，这里直接拒掉。
      const hostHeader = String(req.headers.host ?? '');
      if (hostHeader && !isLoopbackHost(hostHeader)) {
        return sendError(res, 403, `只接受 127.0.0.1 / localhost 访问（收到 Host: ${hostHeader}）`);
      }

      // ---------------------------------------------------------------- api
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, cards: library.list().length, node: process.version });
      }

      if (pathname === '/api/presets' && method === 'GET') {
        return sendJson(res, 200, { items: listPresets(), knobs: KNOB_CATALOG });
      }

      if (pathname === '/api/characters' && method === 'GET') {
        const items = library.list({ q: url.searchParams.get('q') || undefined });
        return sendJson(res, 200, { items, total: items.length });
      }

      if (pathname === '/api/characters' && method === 'POST') {
        const body = await readJson(req);
        const created = library.create(body);
        return sendJson(res, 201, created);
      }

      if (pathname === '/api/characters/derive' && method === 'POST') {
        const body = await readJson(req);
        const out = await derive.derive(body);
        return sendJson(res, out.character ? 201 : 200, out);
      }

      if (pathname === '/api/characters/pull' && method === 'POST') {
        const body = await readJson(req);
        try {
          const out = await puller.pull(body);
          let chat = (out.character && (body.createChat === true || body.importChatlogs === true))
            ? chats.createChat({ characterId: out.character.id })
            : null;
          // 搬历史：只有 Caveduck 个人会话才有 chatlogs；失败不影响卡已经入库
          let logImport = null;
          if (chat && body.withLogs === true && out.platform === 'caveduck' && out.sessionId) {
            try {
              const pulled = await puller.pullChatlogs({
                sessionId: out.sessionId,
                cookie: body.cookie,
                token: body.token,
              });
              logImport = importCaveduckTurns({
                db: library.store.db,
                chatId: chat.id,
                turns: pulled.turns,
                latest: pulled.latest,
              });
              chat = chats.detail(chat.id) ?? chat;
            } catch (err) {
              logImport = { error: err?.message ?? String(err), code: err?.code ?? null };
            }
          }
          return sendJson(res, out.character ? 201 : 200, {
            ...out,
            ...(chat ? { chat } : {}),
            ...(logImport ? { logImport } : {}),
          });
        } catch (err) {
          if (err instanceof PullError) {
            return sendError(res, err.status, err.message, { platform: err.platform, code: err.code });
          }
          throw err;
        }
      }

      // 站内搜卡 / 热门榜：不用离开本地就能找卡，省掉「去网页复制链接」这一跳。
      if (pathname === '/api/platform/search' && method === 'POST') {
        const body = await readJson(req);
        try {
          return sendJson(res, 200, await puller.searchCards(body));
        } catch (err) {
          if (err instanceof PullError) return sendError(res, err.status, err.message, { platform: err.platform });
          throw err;
        }
      }

      if (pathname === '/api/platform/browse' && method === 'POST') {
        const body = await readJson(req);
        try {
          return sendJson(res, 200, await puller.browseCards(body));
        } catch (err) {
          if (err instanceof PullError) return sendError(res, err.status, err.message, { platform: err.platform });
          throw err;
        }
      }

      // 先看 chatlogs 有多少轮、最新状态是什么，再决定要不要搬。
      if (pathname === '/api/platform/chatlogs' && method === 'POST') {
        const body = await readJson(req);
        if (!String(body.sessionId ?? '').trim()) return sendError(res, 400, '要指定 Caveduck 会话 UUID');
        try {
          const pulled = await puller.pullChatlogs(body);
          return sendJson(res, 200, {
            sessionId: pulled.sessionId,
            total: pulled.total,
            pages: pulled.pages,
            preview: pulled.turns.slice(0, 3).map((t) => ({
              user: String(t.user ?? '').slice(0, 120),
              assistant: String(t.assistant ?? '').slice(0, 160),
              createdAt: t.createdAt,
            })),
            latest: pulled.latest,
          });
        } catch (err) {
          if (err instanceof PullError) return sendError(res, err.status, err.message, { platform: err.platform, code: err.code });
          throw err;
        }
      }

      if (pathname === '/api/platform-auth' && method === 'GET') {
        return sendJson(res, 200, publicPlatformAuth(library.dataDir));
      }
      if (pathname === '/api/platform-auth' && method === 'PUT') {
        const body = await readJson(req);
        return sendJson(res, 200, savePlatformAuth(library.dataDir, body));
      }
      if (pathname === '/api/platform/recent' && method === 'POST') {
        const body = await readJson(req);
        try {
          const out = await puller.listRecent(body);
          return sendJson(res, 200, out);
        } catch (err) {
          if (err instanceof PullError) {
            return sendError(res, err.status, err.message, { platform: err.platform, code: err.code });
          }
          throw err;
        }
      }

      if (pathname === '/api/characters/wizard' && method === 'POST') {
        const body = await readJson(req);
        const out = await derive.wizard(body);
        return sendJson(res, out.character ? 201 : 200, out);
      }

      if (pathname === '/api/characters/import' && method === 'POST') {
        const buf = await readBody(req);
        const filename = url.searchParams.get('filename')
          || decodeURIComponent(req.headers['x-filename'] ?? '')
          || 'upload';
        const name = url.searchParams.get('name') || undefined;
        const out = library.importBytes(buf, { filename, name });
        return sendJson(res, 201, out);
      }

      const exprDelMatch = /^\/api\/characters\/([^/]+)\/expressions\/([^/]+)$/.exec(pathname);
      if (exprDelMatch && method === 'DELETE') {
        const cid = decodeURIComponent(exprDelMatch[1]);
        const emo = decodeURIComponent(exprDelMatch[2]);
        const out = library.deleteExpression(cid, emo);
        return out ? sendJson(res, 200, { expressions: out }) : sendError(res, 404, '角色不存在');
      }
      const sceneDelMatch = /^\/api\/characters\/([^/]+)\/scene-media\/([^/]+)$/.exec(pathname);
      if (sceneDelMatch && method === 'DELETE') {
        const cid = decodeURIComponent(sceneDelMatch[1]);
        const tag = decodeURIComponent(sceneDelMatch[2]);
        const out = library.deleteSceneMedia(cid, tag);
        return out ? sendJson(res, 200, { sceneMedia: out }) : sendError(res, 404, '角色不存在');
      }

      const apiMatch = /^\/api\/characters\/([^/]+)(\/[a-z-]+)?$/.exec(pathname);
      if (apiMatch) {
        const id = decodeURIComponent(apiMatch[1]);
        const sub = apiMatch[2] ?? '';

        if (sub === '' && method === 'GET') {
          const detail = library.detail(id);
          return detail ? sendJson(res, 200, detail) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/gallery' && method === 'GET') {
          const detail = library.detail(id);
          if (!detail) return sendError(res, 404, '角色不存在');
          return sendJson(res, 200, {
            id: detail.id,
            name: detail.name,
            items: detail.gallery ?? [],
            stats: detail.galleryStats ?? { total: 0, unlocked: 0, locked: 0, restricted: 0, videos: 0, expressions: 0 },
          });
        }
        if (sub === '' && method === 'PATCH') {
          const body = await readJson(req);
          const updated = library.update(id, body);
          return updated ? sendJson(res, 200, updated) : sendError(res, 404, '角色不存在');
        }
        if (sub === '' && method === 'DELETE') {
          return library.remove(id) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/duplicate' && method === 'POST') {
          const dup = library.duplicate(id);
          return dup ? sendJson(res, 201, dup) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/editor' && method === 'GET') {
          const payload = library.editor(id);
          return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/sections' && method === 'PATCH') {
          const body = await readJson(req);
          const payload = library.updateSections(id, body.sections ?? body);
          return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/widget' && method === 'PATCH') {
          const body = await readJson(req);
          try {
            const payload = library.updateWidget(id, body.widget ?? body);
            return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
          } catch (err) {
            if (err instanceof WidgetError) return sendError(res, 400, err.message);
            throw err;
          }
        }
        if (sub === '/fields' && method === 'PATCH') {
          const body = await readJson(req);
          const payload = library.updateFields(id, body.fields ?? body);
          return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/book' && method === 'PATCH') {
          const body = await readJson(req);
          const payload = library.updateBook(id, body.entries ?? body.book?.entries ?? [], {
            name: body.name ?? body.book?.name ?? '',
          });
          return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/greetings' && method === 'PATCH') {
          const body = await readJson(req);
          const payload = library.updateGreetings(id, body);
          return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/preset' && method === 'POST') {
          const body = await readJson(req);
          const payload = library.applyPreset(id, body.presetId ?? body.preset, { overwrite: !!body.overwrite });
          return payload ? sendJson(res, 200, payload) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/wizard' && method === 'POST') {
          const body = await readJson(req);
          const out = await derive.wizard({ ...body, characterId: id });
          return sendJson(res, 200, out);
        }
        if (sub === '/expressions' && method === 'GET') {
          const out = library.listExpressions(id);
          return out ? sendJson(res, 200, { expressions: out }) : sendError(res, 404, '角色不存在');
        }
        if ((sub === '/expressions' || sub === '/scene-media') && method === 'POST') {
          const ct = String(req.headers['content-type'] ?? '').toLowerCase();
          let keyVal = url.searchParams.get(sub === '/expressions' ? 'emotion' : 'tag') || '';
          let caption = url.searchParams.get('caption') || '';
          let ext = 'png';
          let buf;
          if (ct.includes('application/json')) {
            const body = await readJson(req);
            keyVal = (sub === '/expressions' ? body.emotion : (body.tag ?? body.caption)) || keyVal;
            caption = body.caption || caption;
            const m = /^data:image\/([^;]+);base64,(.+)$/i.exec(String(body.dataUrl || ''));
            if (!m) return sendError(res, 400, '需要有效的 data:image/...;base64 数据');
            ext = m[1].toLowerCase().replace('jpeg', 'jpg');
            buf = Buffer.from(m[2], 'base64');
          } else {
            buf = await readBody(req);
            ext = ct.includes('webp') ? 'webp' : ct.includes('jpeg') ? 'jpg' : ct.includes('gif') ? 'gif' : 'png';
          }
          if (sub === '/expressions') {
            const out = library.setExpression(id, keyVal, { data: buf, ext });
            return out ? sendJson(res, 200, { expressions: out }) : sendError(res, 404, '角色不存在');
          }
          const out = library.addSceneMedia(id, { tag: keyVal, caption, data: buf, ext });
          return out ? sendJson(res, 200, { sceneMedia: out }) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/scene-media' && method === 'GET') {
          const out = library.listSceneMedia(id);
          return out ? sendJson(res, 200, { sceneMedia: out }) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/voice' && method === 'PATCH') {
          const body = await readJson(req);
          const out = library.updateVoice(id, body.voice ?? body);
          return out ? sendJson(res, 200, out) : sendError(res, 404, '角色不存在');
        }
        if (sub === '/export' && method === 'GET') {
          const format = url.searchParams.get('format') || 'png';
          const spec = url.searchParams.get('spec') || 'v3';
          const out = library.export(id, { format, spec });
          if (!out) return sendError(res, 404, '角色不存在');
          res.writeHead(200, {
            'content-type': out.mime,
            'content-length': out.data.length,
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
          });
          return res.end(out.data);
        }
        return sendError(res, 404, '未知的接口');
      }

      // -------------------------------------------------------------- worlds
      if (pathname === '/api/worlds' && method === 'GET') {
        return sendJson(res, 200, { items: library.listWorlds() });
      }
      if (pathname === '/api/worlds' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, library.createWorld(body));
      }
      const worldMatch = /^\/api\/worlds\/([^/]+)$/.exec(pathname);
      if (worldMatch) {
        const wid = decodeURIComponent(worldMatch[1]);
        if (method === 'GET') {
          const w = library.getWorld(wid);
          return w ? sendJson(res, 200, w) : sendError(res, 404, '世界不存在');
        }
        if (method === 'PATCH') {
          const body = await readJson(req);
          const w = library.updateWorld(wid, body);
          return w ? sendJson(res, 200, w) : sendError(res, 404, '世界不存在');
        }
        if (method === 'DELETE') {
          return library.deleteWorld(wid) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, '世界不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      // ----------------------------------------------------------- personals
      if (pathname === '/api/personals' && method === 'GET') {
        return sendJson(res, 200, { items: library.listPersonals() });
      }
      if (pathname === '/api/personals' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, library.createPersonal(body));
      }
      const personalMatch = /^\/api\/personals\/([^/]+)$/.exec(pathname);
      if (personalMatch) {
        const pid = decodeURIComponent(personalMatch[1]);
        if (method === 'GET') {
          const p = library.getPersonal(pid);
          return p ? sendJson(res, 200, p) : sendError(res, 404, '玩家人设不存在');
        }
        if (method === 'PATCH') {
          const body = await readJson(req);
          const p = library.updatePersonal(pid, body);
          return p ? sendJson(res, 200, p) : sendError(res, 404, '玩家人设不存在');
        }
        if (method === 'DELETE') {
          return library.deletePersonal(pid) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, '玩家人设不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      // ------------------------------------------------------------ memories
      const memMatch = /^\/api\/memories\/(\d+)$/.exec(pathname);
      if (memMatch) {
        const id = Number(memMatch[1]);
        if (method === 'PATCH') {
          const body = await readJson(req);
          const updated = chats.memory.update(id, body);
          return updated ? sendJson(res, 200, updated) : sendError(res, 404, '记忆不存在');
        }
        if (method === 'DELETE') {
          return chats.memory.remove(id) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, '记忆不存在');
        }
        return sendError(res, 405, '不支持的方法');
      }

      // ---------------------------------------------------------- settings
      // 取值优先级：默认值 < 演示模式 < 设置文件 < 环境变量（只填空缺）。
      // sources 一并返回，界面才能显示「这个值是谁给的」，避免被悄悄覆盖还不知道。
      const settingsPayload = (s) => ({
        ...publicSettings(s),
        providers: listProviders(),
        gateways: GATEWAYS,
        demoMode: demo,
      });

      if (pathname === '/api/settings' && method === 'GET') {
        return sendJson(res, 200, settingsPayload(runtimeSettings(loadSettings({ dataDir, demo }))));
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        const patch = await readJson(req);
        // 前端把打码后的 key 原样回传时不要覆盖真实 key
        for (const k of ['apiKey', 'embeddingApiKey', 'decisionApiKey', 'auxApiKey', 'imageApiKey', 'translateApiKey', 'ttsApiKey', 'tavilyApiKey']) {
          if (isMaskedKey(patch[k])) delete patch[k];
        }
        const saved = saveSettings({ dataDir, demo }, patch);
        return sendJson(res, 200, { ...settingsPayload(runtimeSettings(saved)), saved: true });
      }

      // 拉模型列表：先把「草稿值」算成一份有效设置，再去问网关。
      // 保存之前也能点「拉取」，失败能立刻看到到底是地址错、key 错还是缺请求头。
      if (pathname === '/api/models' && (method === 'POST' || method === 'GET')) {
        const body = method === 'POST' ? await readJson(req) : {};
        const stored = runtimeSettings(loadSettings({ dataDir, demo }));
        const provider = String(body.provider ?? stored.provider ?? 'openai');
        const providerDef = listProviders().find((p) => p.id === provider);
        if (!providerDef) {
          return sendError(res, 400, `未知 provider：${provider}（支持：${listProviders().map((p) => p.id).join(' / ')}）`);
        }
        const draftBase = String(body.baseUrl ?? '').trim();
        // target=embedding 时，比对的「已存地址/已存 key」要换成向量那套，
        // 否则用户明明存过 embedding key，也会被当成「换了地址又没带 key」。
        const target = String(body.target ?? '').trim().toLowerCase();
        const savedBase = target === 'embedding'
          ? (String(stored.embeddingBaseUrl ?? '').trim() || String(stored.baseUrl ?? '').trim())
          : String(stored.baseUrl ?? '');
        const baseUrl = draftBase || savedBase || providerDef.defaultBaseUrl || '';
        // 关键：只把「存在本机的凭据」用到同一个地址上。
        // body.baseUrl 是一次性草稿，不落盘、设置页也看不出变化 ——
        // 放任它搭配已存 key，等于给任意网页一个「把 key 寄到我服务器」的接口。
        const sameTarget = !draftBase || sameOrigin(draftBase, savedBase);
        const draftKey = typeof body.apiKey === 'string' && body.apiKey.trim() && !body.apiKey.includes('••')
          ? body.apiKey.trim()
          : '';
        const savedKey = target === 'embedding'
          ? (String(stored.embeddingApiKey ?? '').trim() || String(stored.apiKey ?? ''))
          : String(stored.apiKey ?? '');
        const apiKey = draftKey || (sameTarget ? savedKey : '');
        let headers;
        try {
          headers = body.headers !== undefined
            ? normalizeHeaders(body.headers)
            : (sameTarget ? (stored.headers ?? {}) : {});
        } catch (err) {
          return sendError(res, 400, err.message);
        }
        if (!apiKey && !hasHeaderAuth(headers)) {
          return sendError(res, 400, draftBase && !sameTarget
            ? '换了地址又没带 key：为了不把已存的 key 发给别的主机，请在这个请求里填一次 key（保存后就一直用它）。'
            : '还没有可用的凭据：填 API key，或在自定义请求头里写 Authorization。');
        }
        try {
          const out = await listModels(provider, {
            baseUrl, apiKey, headers,
            types: Array.isArray(body.types) && body.types.length ? body.types : null,
          });
          return sendJson(res, 200, {
            ...out,
            provider,
            baseUrl,
            usedStoredKey: !draftKey && sameTarget && !!savedKey,
            withheldStoredKey: !draftKey && !sameTarget && !!savedKey,
            auth: draftKey ? 'draft-key' : savedKey && sameTarget ? 'stored-key' : hasHeaderAuth(headers) ? 'headers' : 'none',
          });
        } catch (err) {
          return sendError(res, err instanceof SettingsError ? 400 : 502, `拉取失败：${err?.message ?? err}`, {
            provider, baseUrl,
          });
        }
      }

      // ------------------------------------------------- M11 向量 / 决策
      // 只读状态：不联网，随时可以查当前会话的索引进度。
      if (pathname === '/api/vector/status' && method === 'GET') {
        const chatId = url.searchParams.get('chatId') || null;
        const stored = runtimeSettings(loadSettings({ dataDir, demo }));
        return sendJson(res, 200, {
          ...chats.vectors.status({ chatId, settings: stored }),
          decision: {
            enabled: !!stored.decision,
            mode: stored.decisionMode ?? 'systemone',
            model: stored.decisionModel ?? '',
            baseUrl: String(stored.decisionBaseUrl ?? '').trim() || deriveDecisionBase(stored.baseUrl),
            endpoint: systemOneEndpoint(String(stored.decisionBaseUrl ?? '').trim() || deriveDecisionBase(stored.baseUrl)),
          },
        });
      }

      if (pathname === '/api/vector/reindex' && method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const chatId = String(body.chatId ?? '').trim();
        if (!chatId) return sendError(res, 400, '要指定 chatId（先打开一个会话再重建索引）');
        const force = body.force === true;
        const limit = Math.round(Math.min(2000, Math.max(1, Number(body.limit) || 384)));
        const stored = runtimeSettings(loadSettings({ dataDir, demo }));
        const out = await chats.vectors.indexChat(chatId, { force, limit, settings: stored });
        if (out.reason === 'disabled') return sendError(res, 400, '向量记忆没开启：先在设置里勾选「向量记忆」并填模型');
        if (out.reason === 'no-base-url') return sendError(res, 400, '没有向量接口地址：填 embeddingBaseUrl 或复用聊天 baseUrl');
        let loreOut = null;
        const chatRow = chatsStore.getChat(library.store.db, chatId);
        const charRow = chatRow ? charsStore.getCharacter(library.store.db, chatRow.character_id) : null;
        if (charRow) {
          const worldRow = charRow.world_id ? charsStore.getWorld(library.store.db, charRow.world_id) : null;
          loreOut = await chats.vectors.indexLore({
            card: charRow.card, cardId: charRow.id, world: worldRow, force, limit, settings: stored,
          });
        }
        return sendJson(res, 200, {
          ...out,
          loreIndexed: loreOut?.indexed ?? 0,
          status: chats.vectors.status({ chatId, settings: stored }),
        });
      }

      if (pathname === '/api/vector/prune' && method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const chatId = body.chatId ? String(body.chatId).trim() : null;
        const stored = runtimeSettings(loadSettings({ dataDir, demo }));
        const out = chats.vectors.pruneStaleModels({ chatId, settings: stored });
        return sendJson(res, 200, {
          ok: true,
          ...out,
          status: chats.vectors.status({ chatId, settings: stored }),
        });
      }

      // ------------------------------------------------- 完整备份与恢复
      if (pathname === '/api/backup' && method === 'GET') {
        const includeSecrets = url.searchParams.get('secrets') === '1';
        const { buffer, manifest } = exportBackupZip({
          db: library.store.db,
          dataDir,
          includeSecrets,
        });
        const stamp = new Date().toISOString().slice(0, 10);
        const filename = `caveduck-backup-${stamp}.zip`;
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'content-length': buffer.length,
          'cache-control': 'no-store',
          'x-backup-counts': JSON.stringify(manifest.counts),
        });
        return res.end(buffer);
      }

      if (pathname === '/api/backup/restore' && method === 'POST') {
        const buf = await readBody(req, 256 * 1024 * 1024);
        const out = restoreBackupZip({ buf, library, dataDir });
        return sendJson(res, 200, out);
      }

      // 用「草稿值」直接打一发 embedding，保存前就能确认模型名和地址对不对。
      if (pathname === '/api/embeddings/test' && method === 'POST') {
        const body = await readJson(req);
        const stored = runtimeSettings(loadSettings({ dataDir, demo }));
        const savedBase = String(stored.embeddingBaseUrl ?? '').trim() || String(stored.baseUrl ?? '').trim();
        const draftBase = String(body.baseUrl ?? '').trim();
        const baseUrl = draftBase || savedBase;
        const sameTarget = !draftBase || sameOrigin(draftBase, savedBase);
        const model = String(body.model ?? stored.embeddingModel ?? '').trim();
        const apiKey = (typeof body.apiKey === 'string' && body.apiKey.trim() && !body.apiKey.includes('••')
          ? body.apiKey.trim()
          : '') || (sameTarget ? (String(stored.embeddingApiKey ?? '').trim() || stored.apiKey) : '');
        let headers;
        try {
          headers = body.headers !== undefined ? normalizeHeaders(body.headers) : (sameTarget ? (stored.headers ?? {}) : {});
        } catch (err) {
          return sendError(res, 400, err.message);
        }
        if (!model) return sendError(res, 400, '先填向量模型名');
        if (!baseUrl) return sendError(res, 400, '先填向量接口地址');
        if (!apiKey && !hasHeaderAuth(headers)) return sendError(res, 400, '没有可用凭据：填 key，或在请求头里带鉴权');
        try {
          const started = Date.now();
          const out = await embed({
            baseUrl, apiKey, headers, model,
            input: ['山顶钟楼的黄铜钥匙', '雨夜门锁', '守门人接过铜钥匙'],
            timeoutMs: 25_000,
          });
          return sendJson(res, 200, {
            ok: true,
            model: out.model,
            dim: out.dim,
            endpoint: out.url,
            ms: Date.now() - started,
            usage: out.usage,
            // 三个样本文本两两余弦：用来肉眼判断「语义把相关句子拉近了吗」
            similarity: {
              keyVsLock: Number(cosine(out.vectors[0], out.vectors[1]).toFixed(4)),
              keyVsGuard: Number(cosine(out.vectors[0], out.vectors[2]).toFixed(4)),
              lockVsGuard: Number(cosine(out.vectors[1], out.vectors[2]).toFixed(4)),
            },
          });
        } catch (err) {
          return sendError(res, err?.status ? 502 : 502, `向量接口失败：${err?.message ?? err}`, {
            baseUrl, model, endpoint: embeddingsEndpoint(baseUrl),
          });
        }
      }

      if (pathname === '/api/decision/test' && method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const stored = runtimeSettings(loadSettings({ dataDir, demo }));
        const savedBase = String(stored.decisionBaseUrl ?? '').trim() || deriveDecisionBase(stored.baseUrl);
        const draftBase = String(body.baseUrl ?? '').trim();
        const sameTarget = !draftBase || sameOrigin(draftBase, savedBase);
        const draftKey = typeof body.apiKey === 'string' && body.apiKey.trim() && !isMaskedKey(body.apiKey)
          ? body.apiKey.trim()
          : '';
        const savedKey = String(stored.decisionApiKey ?? '').trim() || String(stored.apiKey ?? '');
        const resolvedKey = draftKey || (sameTarget ? savedKey : '');
        if (!resolvedKey && !hasHeaderAuth(sameTarget ? (stored.headers ?? {}) : {})) {
          return sendError(res, 400, draftBase && !sameTarget
            ? '换了决策地址又没带 key：为了不把已存的 key 发给别的主机，请在这个请求里填一次 key。'
            : '还没有可用的决策凭据：请先填 API key。');
        }
        const draft = {
          ...stored,
          apiKey: sameTarget ? stored.apiKey : '',
          headers: sameTarget ? (stored.headers ?? {}) : {},
          decision: true,
          decisionModel: String(body.model ?? stored.decisionModel ?? '').trim(),
          decisionBaseUrl: draftBase || String(stored.decisionBaseUrl ?? '').trim(),
          decisionMode: String(body.mode ?? stored.decisionMode ?? 'systemone').trim(),
          decisionApiKey: resolvedKey,
        };
        try {
          const out = await chats.decisions.test(draft);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendError(res, 502, `决策接口失败：${err?.message ?? err}`, {
            baseUrl: draft.decisionBaseUrl || deriveDecisionBase(draft.baseUrl),
          });
        }
      }

      // ------------------------------------------------------------- chats
      if (pathname === '/api/chats' && method === 'GET') {
        const isGroupParam = url.searchParams.get('kind') === 'group' ? true
          : (url.searchParams.get('kind') === 'solo' ? false : undefined);
        const pinnedParam = url.searchParams.get('pinned') === '1' ? true
          : (url.searchParams.get('pinned') === '0' ? false : undefined);
        const items = chats.listChats({
          characterId: url.searchParams.get('characterId') || undefined,
          q: url.searchParams.get('q') || undefined,
          pinned: pinnedParam,
          isGroup: isGroupParam,
        });
        return sendJson(res, 200, { items, total: items.length });
      }

      if (pathname === '/api/chats' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, chats.createChat(body));
      }

      // -------------------------------------------------- M15 预设 / 快捷回复
      if (pathname === '/api/prompt-presets' && method === 'GET') {
        const builtins = Object.values(BUILTIN_PROMPT_PRESETS).map((p) => ({
          id: p.id, name: p.name, description: p.description, isDefault: false, builtIn: true, preset: p,
        }));
        const custom = extrasStore.listPromptPresets(library.store.db).map((p) => ({ ...p, builtIn: false }));
        return sendJson(res, 200, { items: [...builtins, ...custom] });
      }
      if ((pathname === '/api/prompt-presets' || pathname === '/api/prompt-presets/import') && method === 'POST') {
        const body = await readJson(req);
        const raw = body.data ?? body.preset ?? body;
        let parsed;
        try {
          parsed = parsePromptPreset(raw, { fallbackName: body.name || '导入预设' });
        } catch (err) {
          return sendError(res, 400, err.message);
        }
        const created = extrasStore.createPromptPreset(library.store.db, {
          name: body.name || parsed.name,
          description: body.description ?? parsed.description,
          preset: parsed,
          isDefault: !!body.isDefault,
        });
        return sendJson(res, 201, created);
      }
      const ppMatch = /^\/api\/prompt-presets\/([^/]+)$/.exec(pathname);
      if (ppMatch) {
        const pid = decodeURIComponent(ppMatch[1]);
        if (method === 'PATCH') {
          const body = await readJson(req);
          const updated = extrasStore.updatePromptPreset(library.store.db, pid, body);
          return updated ? sendJson(res, 200, updated) : sendError(res, 404, '预设不存在');
        }
        if (method === 'DELETE') {
          return extrasStore.deletePromptPreset(library.store.db, pid)
            ? sendJson(res, 200, { ok: true })
            : sendError(res, 404, '预设不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      if (pathname === '/api/quick-replies' && method === 'GET') {
        const scope = url.searchParams.get('scope') || undefined;
        return sendJson(res, 200, { items: extrasStore.listQuickReplies(library.store.db, { scope }) });
      }
      if (pathname === '/api/quick-replies' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, extrasStore.createQuickReply(library.store.db, body));
      }
      const qrMatch = /^\/api\/quick-replies\/([^/]+)$/.exec(pathname);
      if (qrMatch) {
        const qid = decodeURIComponent(qrMatch[1]);
        if (method === 'PATCH') {
          const body = await readJson(req);
          const updated = extrasStore.updateQuickReply(library.store.db, qid, body);
          return updated ? sendJson(res, 200, updated) : sendError(res, 404, '快捷回复不存在');
        }
        if (method === 'DELETE') {
          return extrasStore.deleteQuickReply(library.store.db, qid)
            ? sendJson(res, 200, { ok: true })
            : sendError(res, 404, '快捷回复不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      // --------------------------------------------- M15 多模态上传 / 生图 / TTS
      if (pathname === '/api/uploads' && method === 'POST') {
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        if (ct.includes('application/json')) {
          const body = await readJson(req);
          if (typeof body.textContent === 'string') {
            return sendJson(res, 201, {
              id: `txt_${Date.now()}`,
              name: String(body.filename || 'attachment.txt'),
              mime: 'text/plain',
              textContent: body.textContent.slice(0, 500_000),
              size: body.textContent.length,
            });
          }
          const m = /^data:(image\/[^;]+);base64,(.+)$/i.exec(String(body.dataUrl || ''));
          if (!m) return sendError(res, 400, '需要有效的 data:image/...;base64 数据或 textContent');
          const mime = m[1].toLowerCase();
          const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
          const buf = Buffer.from(m[2], 'base64');
          const rel = library.saveAsset('uploads', `up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, { data: buf, ext });
          return sendJson(res, 201, {
            id: rel.split('/').pop(),
            name: String(body.filename || rel.split('/').pop()),
            mime,
            path: rel,
            url: `/assets/${rel.replace(/^assets\//, '')}`,
            size: buf.length,
          });
        }
        const buf = await readBody(req, 16 * 1024 * 1024);
        const filename = url.searchParams.get('filename') || decodeURIComponent(req.headers['x-filename'] ?? 'upload.png');
        const ext = (path.extname(filename).slice(1) || (ct.includes('webp') ? 'webp' : ct.includes('jpeg') ? 'jpg' : 'png')).toLowerCase();
        if (/\.(txt|md|json|csv|log)$/i.test(filename) || ct.startsWith('text/')) {
          const text = buf.toString('utf8');
          return sendJson(res, 201, { id: `txt_${Date.now()}`, name: filename, mime: 'text/plain', textContent: text.slice(0, 500_000), size: buf.length });
        }
        const rel = library.saveAsset('uploads', `up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, { data: buf, ext });
        return sendJson(res, 201, {
          id: rel.split('/').pop(),
          name: filename,
          mime: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
          path: rel,
          url: `/assets/${rel.replace(/^assets\//, '')}`,
          size: buf.length,
        });
      }

      if (pathname === '/api/images/generate' && method === 'POST') {
        const body = await readJson(req);
        const chatRow = body.chatId ? chatsStore.getChat(library.store.db, body.chatId) : null;
        const rt = chats.runtime(chatRow);
        const out = await chats.images.generate({ prompt: body.prompt, size: body.size, settings: rt });
        return sendJson(res, 200, out);
      }

      if (pathname === '/api/tts/speak' && method === 'POST') {
        const body = await readJson(req);
        const charRow = body.characterId ? charsStore.getCharacter(library.store.db, body.characterId) : null;
        const chatRow = body.chatId ? chatsStore.getChat(library.store.db, body.chatId) : null;
        const rt = chats.runtime(chatRow);
        const out = await chats.tts.speak({
          text: body.text ?? '',
          character: charRow,
          voice: body.voice,
          speed: body.speed,
          settings: rt,
        });
        if (out.mode === 'browser') return sendJson(res, 200, out);
        res.writeHead(200, {
          'content-type': out.mime || 'audio/wav',
          'content-length': out.data.length,
          'cache-control': 'no-store',
        });
        return res.end(out.data);
      }

      // --------------------------------------------- M15 工具 / 变量 / MCP / 插件
      if (pathname === '/api/tools' && method === 'GET') {
        const chatId = url.searchParams.get('chatId') || null;
        const chatRow = chatId ? chatsStore.getChat(library.store.db, chatId) : null;
        const rt = chats.runtime(chatRow);
        const items = chats.tools.listTools({
          chatId,
          characterId: url.searchParams.get('characterId') || chatRow?.character_id || null,
          settings: rt,
          chatState: chatRow?.state ?? {},
        }).map(({ execute, ...meta }) => meta);
        return sendJson(res, 200, { items });
      }

      if (pathname === '/api/variables') {
        const scope = url.searchParams.get('scope') || 'global';
        if (method === 'GET') {
          return sendJson(res, 200, { scope, variables: extrasStore.listVariables(library.store.db, { scope }) });
        }
        if (method === 'PUT') {
          const body = await readJson(req);
          const s = body.scope || scope;
          const v = extrasStore.setVariable(library.store.db, { scope: s, key: body.key, value: body.value });
          return sendJson(res, 200, { scope: s, key: body.key, value: v });
        }
        if (method === 'DELETE') {
          const key = url.searchParams.get('key');
          if (key) extrasStore.deleteVariable(library.store.db, { scope, key });
          else extrasStore.clearVariables(library.store.db, { scope });
          return sendJson(res, 200, { ok: true });
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      if (pathname === '/api/mcp/servers' && method === 'GET') {
        return sendJson(res, 200, { items: chats.mcp.listServers() });
      }
      if (pathname === '/api/mcp/servers' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, extrasStore.createMcpServer(library.store.db, body));
      }
      const mcpSyncMatch = /^\/api\/mcp\/servers\/([^/]+)\/sync$/.exec(pathname);
      if (mcpSyncMatch && method === 'POST') {
        const sid = decodeURIComponent(mcpSyncMatch[1]);
        return sendJson(res, 200, await chats.mcp.syncServer(sid));
      }
      const mcpMatch = /^\/api\/mcp\/servers\/([^/]+)$/.exec(pathname);
      if (mcpMatch) {
        const sid = decodeURIComponent(mcpMatch[1]);
        if (method === 'PATCH') {
          const body = await readJson(req);
          const out = extrasStore.updateMcpServer(library.store.db, sid, body);
          return out ? sendJson(res, 200, out) : sendError(res, 404, 'MCP 服务不存在');
        }
        if (method === 'DELETE') {
          return extrasStore.deleteMcpServer(library.store.db, sid)
            ? sendJson(res, 200, { ok: true })
            : sendError(res, 404, 'MCP 服务不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      if (pathname === '/mcp') {
        if (method !== 'POST') return sendError(res, 405, 'MCP 只接受 POST JSON-RPC');
        const rt = runtimeSettings(loadSettings({ dataDir, demo }));
        if (!rt.mcpServerEnabled) return sendError(res, 403, '本地 MCP 服务未开启（请在扩展与工具面板勾选启用）');
        const body = await readJson(req);
        const rpcRes = handleLocalMcpRpc(body, { library, chatService: chats });
        if (rpcRes.status === 202) {
          res.writeHead(202);
          return res.end();
        }
        return sendJson(res, rpcRes.status, rpcRes.body);
      }

      if (pathname === '/api/plugins' && method === 'GET') {
        return sendJson(res, 200, { items: chats.plugins.list() });
      }
      if (pathname === '/api/plugins' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, chats.plugins.install(body));
      }
      if (pathname === '/api/plugins/import' && method === 'POST') {
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        if (ct.includes('application/json')) {
          const body = await readJson(req);
          return sendJson(res, 201, chats.plugins.install(body));
        }
        const buf = await readBody(req);
        if (isZip(buf)) return sendJson(res, 201, chats.plugins.importTpg(buf));
        const filename = url.searchParams.get('filename') || decodeURIComponent(req.headers['x-filename'] ?? 'plugin.js');
        return sendJson(res, 201, chats.plugins.install({
          name: filename.replace(/\.[^.]+$/, '') || '导入插件',
          code: buf.toString('utf8'),
        }));
      }
      const plgTestMatch = /^\/api\/plugins\/([^/]+)\/test$/.exec(pathname);
      if (plgTestMatch && method === 'POST') {
        const pid = decodeURIComponent(plgTestMatch[1]);
        const body = await readJson(req).catch(() => ({}));
        return sendJson(res, 200, await chats.plugins.testPlugin(pid, body));
      }
      const plgMatch = /^\/api\/plugins\/([^/]+)$/.exec(pathname);
      if (plgMatch) {
        const pid = decodeURIComponent(plgMatch[1]);
        if (method === 'PATCH') {
          const body = await readJson(req);
          const out = chats.plugins.update(pid, body);
          return out ? sendJson(res, 200, out) : sendError(res, 404, '插件不存在');
        }
        if (method === 'DELETE') {
          return chats.plugins.remove(pid) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, '插件不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      // 聊天记录导入：SillyTavern JSONL 或本平台导出的 JSONL 都吃
      if (pathname === '/api/chats/import' && method === 'POST') {
        const body = await readJson(req);
        const characterId = String(body.characterId ?? '').trim();
        if (!characterId) return sendError(res, 400, '要指定 characterId（导入到一个角色下）');
        const exists = library.store.db.prepare('SELECT id FROM character WHERE id = ?').get(characterId);
        if (!exists) return sendError(res, 404, '角色不存在');
        const text = String(body.data ?? body.jsonl ?? '');
        if (!text.trim()) return sendError(res, 400, '没有可导入的内容（data 为空）');
        const chat = chats.createChat({ characterId, title: String(body.title ?? '').trim() || '导入的聊天' });
        const out = importChatJsonl({ db: library.store.db, chatId: chat.id, text });
        return sendJson(res, 201, { ...out, chat: chats.detail(chat.id) });
      }

      // 消息分支：生成平行变体 / 切换变体
      const varMatch = /^\/api\/chats\/([^/]+)\/messages\/(\d+)\/variant$/.exec(pathname);
      if (varMatch) {
        const chatId = decodeURIComponent(varMatch[1]);
        const messageId = Number(varMatch[2]);
        if (method === 'POST') {
          return streamSse(res, req, (signal) => chats.branchReply({ chatId, messageId, signal }));
        }
        if (method === 'PATCH') {
          const body = await readJson(req);
          return sendJson(res, 200, chats.selectVariant(chatId, messageId, body.index));
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      // 消息翻译
      const transMatch = /^\/api\/chats\/([^/]+)\/messages\/(\d+)\/translate$/.exec(pathname);
      if (transMatch && method === 'POST') {
        const chatId = decodeURIComponent(transMatch[1]);
        const messageId = Number(transMatch[2]);
        const body = await readJson(req).catch(() => ({}));
        const out = await chats.translate.translateMessage({
          chatId,
          messageId,
          targetLang: body.targetLang,
          force: !!body.force,
        });
        return sendJson(res, 200, out);
      }

      // 群成员管理（必须放在 chatMatch 之前）
      const memMgrMatch = /^\/api\/chats\/([^/]+)\/members(?:\/([^/]+))?$/.exec(pathname);
      if (memMgrMatch) {
        const chatId = decodeURIComponent(memMgrMatch[1]);
        const charId = memMgrMatch[2] ? decodeURIComponent(memMgrMatch[2]) : null;
        if (!charId && method === 'GET') {
          const detail = chats.detail(chatId);
          return detail ? sendJson(res, 200, { members: detail.members, groupMode: detail.groupMode }) : sendError(res, 404, '会话不存在');
        }
        if (!charId && method === 'POST') {
          const body = await readJson(req);
          return sendJson(res, 200, chats.addMember(chatId, body));
        }
        if (charId && method === 'PATCH') {
          const body = await readJson(req);
          return sendJson(res, 200, chats.updateMember(chatId, charId, body));
        }
        if (charId && method === 'DELETE') {
          return sendJson(res, 200, chats.removeMember(chatId, charId));
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      // 单条消息：改正文 / 删除（路径比 /api/chats/:id 更长，必须先匹配）
      const msgMatch = /^\/api\/chats\/([^/]+)\/messages\/(\d+)$/.exec(pathname);
      if (msgMatch) {
        const chatId = decodeURIComponent(msgMatch[1]);
        const messageId = Number(msgMatch[2]);
        if (method === 'PATCH') {
          const body = await readJson(req);
          return sendJson(res, 200, chats.editMessage(chatId, messageId, body.body ?? body.content));
        }
        if (method === 'DELETE') {
          return chats.deleteMessage(chatId, messageId)
            ? sendJson(res, 200, { ok: true })
            : sendError(res, 404, '消息不存在');
        }
        return sendError(res, 405, `不支持 ${method}`);
      }

      const chatMatch = /^\/api\/chats\/([^/]+)(\/[a-z-]+)?$/.exec(pathname);
      if (chatMatch) {
        const chatId = decodeURIComponent(chatMatch[1]);
        const sub = chatMatch[2] ?? '';

        if (sub === '' && method === 'GET') {
          const detail = chats.detail(chatId);
          return detail ? sendJson(res, 200, detail) : sendError(res, 404, '会话不存在');
        }
        if (sub === '' && method === 'PATCH') {
          const body = await readJson(req);
          let ok = false;
          if (body.title !== undefined) ok = !!chats.rename(chatId, body.title) || ok;
          if (body.pinned !== undefined) ok = !!chats.pin(chatId, body.pinned) || ok;
          if (body.personalId !== undefined) ok = !!chats.setPersonal(chatId, body.personalId) || ok;
          if (body.groupMode !== undefined) ok = !!chats.setGroupMode(chatId, body.groupMode) || ok;
          if (body.settings !== undefined) ok = !!chats.updateSettings(chatId, body.settings) || ok;
          if (!ok) return sendError(res, 404, '会话不存在');
          return sendJson(res, 200, chats.detail(chatId));
        }
        if (sub === '/settings' && (method === 'PATCH' || method === 'PUT')) {
          const body = await readJson(req);
          const updated = chats.updateSettings(chatId, body);
          return updated ? sendJson(res, 200, updated) : sendError(res, 404, '会话不存在');
        }
        if (sub === '/export' && method === 'GET') {
          const detail = chats.detail(chatId);
          if (!detail) return sendError(res, 404, '会话不存在');
          const fmt = String(url.searchParams.get('format') ?? 'jsonl').trim().toLowerCase();
          const args = {
            db: library.store.db,
            chatId,
            characterName: detail.characterName,
            userName: detail.personal?.name ?? '你',
          };
          const isTxt = fmt === 'txt';
          const text = isTxt ? exportChatTxt(args) : exportChatJsonl(args);
          const safeTitle = (detail.title || 'chat').replace(/[\\/:*?"<>|]/g, '_');
          const filename = `${safeTitle}.${isTxt ? 'txt' : 'jsonl'}`;
          const body = Buffer.from(text, 'utf8');
          res.writeHead(200, {
            'content-type': isTxt ? 'text/plain; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
            'content-length': body.length,
            'cache-control': 'no-store',
          });
          return res.end(body);
        }
        if (sub === '/stats' && method === 'GET') {
          const stats = chats.stats(chatId);
          return stats ? sendJson(res, 200, stats) : sendError(res, 404, '会话不存在');
        }
        if (sub === '/clone' && method === 'POST') {
          const body = await readJson(req).catch(() => ({}));
          const cloned = chats.cloneChat(chatId, {
            upToMessageId: body.upToMessageId ?? null,
            title: body.title ?? '',
          });
          return cloned ? sendJson(res, 201, cloned) : sendError(res, 404, '会话不存在');
        }
        if (sub === '' && method === 'DELETE') {
          return chats.remove(chatId) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, '会话不存在');
        }
        if (sub === '/memories' && method === 'GET') {
          const panel = chats.memory.panel(chatId);
          return panel ? sendJson(res, 200, panel) : sendError(res, 404, '会话不存在');
        }
        if (sub === '/memories' && method === 'POST') {
          const body = await readJson(req);
          const item = chats.memory.add(chatId, body);
          return item ? sendJson(res, 201, item) : sendError(res, 404, '会话不存在');
        }
        if (sub === '/compact' && method === 'POST') {
          const body = await readJson(req).catch(() => ({}));
          const result = await chats.memory.compact(chatId, { force: body.force !== false });
          if (!result.ok && result.reason === '会话不存在') return sendError(res, 404, '会话不存在');
          return sendJson(res, result.ok ? 200 : 502, { ...result, status: chats.memory.status(chatId) });
        }
        if (sub === '/prompt' && method === 'POST') {
          const body = await readJson(req);
          const withText = body.text === true || url.searchParams.get('text') === '1';
          const { prompt, settings, lorebookHits, knobs } = chats.prepare(chatId, body.content ?? body.input ?? '', {
            allowEmptyInput: true,
            withText,
          });
          return sendJson(res, 200, {
            report: prompt.report,
            system: prompt.system,
            postHistory: prompt.postHistory,
            messages: prompt.messages,
            segments: withText ? prompt.report.segments : undefined,
            lorebookHits,
            knobs,
            model: settings.model,
            provider: settings.provider,
            withText,
          });
        }
        if (sub === '/messages' && method === 'GET') {
          const beforeId = url.searchParams.get('beforeId');
          const limit = url.searchParams.get('limit');
          const page = chats.listOlderMessages(chatId, {
            beforeId: beforeId ? Number(beforeId) : undefined,
            limit: limit ? Number(limit) : 100,
          });
          return page ? sendJson(res, 200, page) : sendError(res, 404, '会话不存在');
        }
        if (sub === '/messages' && method === 'POST') {
          const body = await readJson(req);
          const content = String(body.content ?? body.input ?? '').trim();
          const attachments = Array.isArray(body.attachments) ? body.attachments : [];
          if (!content && !attachments.length) return sendError(res, 400, '消息不能为空');   // 先校验再开流，别让 200 里塞个错误事件
          return streamSse(res, req, (signal) => chats.send({
            chatId,
            input: content,
            attachments,
            speakerId: body.speakerId || null,
            groupMode: body.groupMode || null,
            manualDirectorNote: body.manualDirectorNote || '',
            signal,
          }));
        }
        if (sub === '/turn' && method === 'POST') {
          const body = await readJson(req).catch(() => ({}));
          return streamSse(res, req, (signal) => chats.triggerGroupTurn({
            chatId,
            speakerId: body.speakerId || null,
            signal,
          }));
        }
        if (sub === '/imagine' && method === 'POST') {
          const body = await readJson(req);
          const chatRow = chatsStore.getChat(library.store.db, chatId);
          if (!chatRow) return sendError(res, 404, '会话不存在');
          const rt = chats.runtime(chatRow);
          const img = await chats.images.generate({ prompt: body.prompt, size: body.size, settings: rt });
          const injectText = String(rt.imageInjectTemplate || '[场景插画：{{prompt}}]').replaceAll('{{prompt}}', img.prompt);
          const msg = body.inject !== false
            ? messagesStore.appendMessage(library.store.db, {
              chatId,
              role: 'assistant',
              characterId: chatRow.character_id,
              speakerName: body.speakerName || '',
              body: `${injectText}\n\n![${img.prompt}](${img.url})`,
              meta: { generatedImages: [img] },
            })
            : null;
          return sendJson(res, 200, { image: img, message: msg });
        }
        if (sub === '/regenerate' && method === 'POST') {
          const body = await readJson(req).catch(() => ({}));
          const detail = chats.detail(chatId);
          if (!detail) return sendError(res, 404, '会话不存在');
          const fromUser = body.fromUser === true;
          if (!fromUser && !detail.messages.some((m) => m.role === 'assistant')) {
            return sendError(res, 400, '还没有回复可以重生成');
          }
          if (fromUser && !detail.messages.some((m) => m.role === 'user')) {
            return sendError(res, 400, '还没有用户消息可以重来');
          }
          return streamSse(res, req, (signal) => chats.regenerate({
            chatId,
            messageId: body.messageId ?? null,
            fromUser,
            signal,
          }));
        }
        if (sub === '/continue' && method === 'POST') {
          const detail = chats.detail(chatId);
          if (!detail) return sendError(res, 404, '会话不存在');
          if (detail.messages.at(-1)?.role !== 'assistant') {
            return sendError(res, 400, '最后一条不是助手回复，没法续写');
          }
          return streamSse(res, req, (signal) => chats.continueReply({ chatId, signal }));
        }
        if (sub === '/branch' && method === 'POST') {
          const body = await readJson(req).catch(() => ({}));
          return streamSse(res, req, (signal) => chats.branchReply({ chatId, messageId: body.messageId ?? null, signal }));
        }
        return sendError(res, 404, '未知的接口');
      }

      // /api/ 下的其余路径：没匹配到路由就是 404；方法不对是 405
      if (pathname.startsWith('/api/')) {
        return sendError(res, method === 'GET' || method === 'HEAD' ? 404 : 405, '未知的接口');
      }

      // ------------------------------------------------------------- assets
      if (pathname.startsWith('/assets/')) {
        const file = safeJoin(path.join(library.dataDir, 'assets'), pathname.slice('/assets/'.length));
        if (!file) return sendError(res, 400, '非法路径');
        return sendFile(res, file);
      }

      // ------------------------------------------------------------- static
      if (method === 'GET' || method === 'HEAD') {
        const target = pathname === '/' ? '/index.html' : pathname;
        const file = safeJoin(webDir, target);
        if (!file) return sendError(res, 400, '非法路径');
        if (fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(res, file);
        // 单页应用：未知路径回 index.html，前端自己路由
        return sendFile(res, path.join(webDir, 'index.html'));
      }

      return sendError(res, 405, `不支持 ${method}`);
    } catch (err) {
      if (err instanceof CardImportError) {
        return sendJson(res, 422, {
          error: err.message,
          issues: err.issues,
          warnings: err.warnings,
          format: err.format,
        });
      }
      const status = err?.status ?? 500;
      if (status >= 500) console.error('[500]', req.method, pathname, err);
      return sendError(res, status, err?.message ?? '服务器内部错误');
    }
  });

  server.library = library;
  server.chats = chats;
  server.derive = derive;
  return server;
}

/** 起服务。port=0 时由系统分配（测试用）。 */
export function start({ port = 8787, host = '127.0.0.1', library, chatService, deriveService, puller, demo = false, webDir } = {}) {
  const server = createServer({ library, chatService, deriveService, puller, demo, webDir });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://${host}:${addr.port}` });
    });
  });
}
