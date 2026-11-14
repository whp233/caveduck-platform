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
} from '../service/settings.js';
import { ChatService } from '../service/chat.js';
import { listProviders } from '../providers/index.js';
import { WidgetError } from '../core/sections.js';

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
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw Object.assign(new Error(`JSON 解析失败：${err.message}`), { status: 400 });
  }
}

/**
 * 把服务层的异步生成器接成 SSE。客户端断开 → AbortController → 服务层保存半截。
 * 返回 undefined 是为了让调用处直接 `return streamSse(...)`。
 */
async function streamSse(res, req, source) {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.on('close', onClose);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');

  try {
    for await (const ev of source) {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
  } catch (err) {
    res.write(`event: error\ndata: ${JSON.stringify({ message: err?.message ?? '生成失败', status: err?.status ?? 0 })}\n\n`);
  } finally {
    res.off('close', onClose);
    res.end();
  }
  return undefined;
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
export function createServer({ library, chatService, webDir = WEB_DIR } = {}) {
  if (!library) throw new Error('createServer 需要 library');
  const chats = chatService ?? new ChatService({ library });
  const dataDir = library.dataDir || path.join(import.meta.dirname, '..', '..', 'data');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname } = url;
    const method = req.method ?? 'GET';

    try {
      // ---------------------------------------------------------------- api
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, cards: library.list().length, node: process.version });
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

      if (pathname === '/api/characters/import' && method === 'POST') {
        const buf = await readBody(req);
        const filename = url.searchParams.get('filename')
          || decodeURIComponent(req.headers['x-filename'] ?? '')
          || 'upload';
        const name = url.searchParams.get('name') || undefined;
        const out = library.importBytes(buf, { filename, name });
        return sendJson(res, 201, out);
      }

      const apiMatch = /^\/api\/characters\/([^/]+)(\/[a-z-]+)?$/.exec(pathname);
      if (apiMatch) {
        const id = decodeURIComponent(apiMatch[1]);
        const sub = apiMatch[2] ?? '';

        if (sub === '' && method === 'GET') {
          const detail = library.detail(id);
          return detail ? sendJson(res, 200, detail) : sendError(res, 404, '角色不存在');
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
      if (pathname === '/api/settings' && method === 'GET') {
        const s = runtimeSettings(loadSettings({ dataDir }));
        const pub = publicSettings(s);
        return sendJson(res, 200, { ...pub, providers: listProviders() });
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        const patch = await readJson(req);
        // 前端把打码后的 key 原样回传时不要覆盖真实 key
        if (typeof patch.apiKey === 'string' && patch.apiKey.includes('••')) delete patch.apiKey;
        const saved = saveSettings({ dataDir }, patch);
        return sendJson(res, 200, publicSettings(runtimeSettings(saved)));
      }

      // ------------------------------------------------------------- chats
      if (pathname === '/api/chats' && method === 'GET') {
        const items = chats.listChats({ characterId: url.searchParams.get('characterId') || undefined });
        return sendJson(res, 200, { items, total: items.length });
      }

      if (pathname === '/api/chats' && method === 'POST') {
        const body = await readJson(req);
        return sendJson(res, 201, chats.createChat(body));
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
          if (!ok) return sendError(res, 404, '会话不存在');
          return sendJson(res, 200, chats.detail(chatId));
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
          const { prompt, settings } = chats.prepare(chatId, body.content ?? body.input ?? '', {
            allowEmptyInput: true,
            withText,
          });
          return sendJson(res, 200, {
            report: prompt.report,
            system: prompt.system,
            postHistory: prompt.postHistory,
            messages: prompt.messages,
            segments: withText ? prompt.report.segments : undefined,
            model: settings.model,
            provider: settings.provider,
            withText,
          });
        }
        if (sub === '/messages' && method === 'POST') {
          const body = await readJson(req);
          const content = String(body.content ?? body.input ?? '').trim();
          if (!content) return sendError(res, 400, '消息不能为空');   // 先校验再开流，别让 200 里塞个错误事件
          return streamSse(res, req, chats.send({ chatId, input: content }));
        }
        if (sub === '/regenerate' && method === 'POST') {
          const body = await readJson(req).catch(() => ({}));
          const detail = chats.detail(chatId);
          if (!detail) return sendError(res, 404, '会话不存在');
          if (!detail.messages.some((m) => m.role === 'assistant')) {
            return sendError(res, 400, '还没有回复可以重生成');
          }
          return streamSse(res, req, chats.regenerate({ chatId, messageId: body.messageId ?? null }));
        }
        if (sub === '/continue' && method === 'POST') {
          const detail = chats.detail(chatId);
          if (!detail) return sendError(res, 404, '会话不存在');
          if (detail.messages.at(-1)?.role !== 'assistant') {
            return sendError(res, 400, '最后一条不是助手回复，没法续写');
          }
          return streamSse(res, req, chats.continueReply({ chatId }));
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
  return server;
}

/** 起服务。port=0 时由系统分配（测试用）。 */
export function start({ port = 8787, host = '127.0.0.1', library, chatService, webDir } = {}) {
  const server = createServer({ library, chatService, webDir });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://${host}:${addr.port}` });
    });
  });
}
