// 三平台在线只读拉取器（Caveduck / EdenChat / DZMM.ai）。
//
// 只在两种合规路径工作：
//   1. 匿名公开接口：Caveduck GET /api/character/<uuid>、Eden GET /api/works/<uuid> + /jsx-components
//   2. 用户明确提供自有凭据（Cookie / Bearer）读取自己的会话或对自己的卡执行 DZMM prefill 提取
// 严禁利用越权或绕过验证码门；DZMM 默认保持低频纪律并透传 418 captcha 状态提示。
import { DeriveService } from './derive.js';
import { htmlToText } from '../core/derive.js';
import { classifyUniversalUrl, chubApiUrl, parseUniversalResponse } from '../core/universalImport.js';
import { normalizePlatform, resolvePlatformAuth } from './platformAuth.js';
import {
  extFromMime, isVideoMime, mediaDownloadPlan, mediaLocalName, applyMediaDownloads,
  rewriteHtmlImageUrls, sniffMediaExt, extractCaveduckMedia, normalizeCaveduckAlbum,
} from '../core/mediaAssets.js';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class PullError extends Error {
  constructor(message, { status = 400, platform = null, code = null } = {}) {
    super(message);
    this.name = 'PullError';
    this.status = status;
    this.platform = platform;
    this.code = code;
  }
}

/**
 * 解析用户输入的目标：支持完整网址、`platform:id`、或裸 UUID + 显式 platform。
 * @returns {{ platform: 'caveduck'|'eden'|'dzmm', kind: string, id: string, raw: string }}
 */
export function parsePlatformTarget(target = '', platformHint = 'auto') {
  const raw = String(target ?? '').trim();
  if (!raw) throw new PullError('请填写平台链接或 UUID', { status: 400 });

  const prefixed = /^(caveduck|eden|eden-chat|dzmm)(?:-(session|work|conv|chat))?:(.+)$/i.exec(raw);
  if (prefixed) {
    const p = prefixed[1].toLowerCase().startsWith('eden') ? 'eden' : prefixed[1].toLowerCase();
    const kindHint = prefixed[2]?.toLowerCase();
    const rest = prefixed[3].trim();
    const id = UUID_RE.exec(rest)?.[0] || rest;
    const kind = kindHint === 'session' ? 'session'
      : kindHint === 'conv' || kindHint === 'chat' ? (p === 'eden' ? 'conversation' : p === 'caveduck' ? 'session' : 'chat')
      : (p === 'eden' ? 'work' : p === 'caveduck' ? 'character' : 'chat');
    return { platform: p, kind, id, raw };
  }

  let url = null;
  try {
    url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
  } catch { /* 非 URL */ }

  if (url && /(^|\.)caveduck\.(io|ai)$/i.test(url.hostname)) {
    const id = UUID_RE.exec(url.pathname)?.[0] || url.pathname.split('/').filter(Boolean).pop() || '';
    if (!id) throw new PullError('Caveduck 链接里没找到 UUID', { status: 400, platform: 'caveduck' });
    const isSession = /\/(talk|chat|debug|chat-session)\//i.test(url.pathname);
    return { platform: 'caveduck', kind: isSession ? 'session' : 'character', id, raw };
  }

  if (url && /(^|\.)eden-chat\.com$/i.test(url.hostname)) {
    const id = UUID_RE.exec(url.pathname)?.[0] || url.pathname.split('/').filter(Boolean).pop() || '';
    if (!id) throw new PullError('EdenChat 链接里没找到 UUID', { status: 400, platform: 'eden' });
    const isConv = /\/(chat|conversations)\//i.test(url.pathname);
    return { platform: 'eden', kind: isConv ? 'conversation' : 'work', id, raw };
  }

  if (url && /(^|\.)(dzmm\.ai|lumivale\.xyz)$/i.test(url.hostname)) {
    const id = UUID_RE.exec(url.pathname)?.[0] || url.searchParams.get('chatId') || url.pathname.split('/').filter(Boolean).pop() || '';
    if (!id) throw new PullError('DZMM 链接里没找到 chatId / UUID', { status: 400, platform: 'dzmm' });
    return { platform: 'dzmm', kind: 'chat', id, raw };
  }

  const hint = String(platformHint || 'auto').toLowerCase();
  const explicitHttpUrl = /^https?:\/\//i.test(raw) || (url && url.hostname.includes('.'));
  if (explicitHttpUrl && (hint === 'auto' || hint === 'universal' || hint === 'chub' || hint === 'janitorai')) {
    const uInfo = classifyUniversalUrl(url.toString());
    if (uInfo) {
      return { platform: 'universal', kind: hint === 'auto' ? uInfo.kind : hint, id: uInfo.url, urlInfo: uInfo, raw };
    }
  }
  const id = UUID_RE.exec(raw)?.[0] || raw;
  if (hint === 'caveduck' || hint === 'caveduck-public') return { platform: 'caveduck', kind: 'character', id, raw };
  if (hint === 'caveduck-session') return { platform: 'caveduck', kind: 'session', id, raw };
  if (hint === 'eden' || hint === 'eden-work') return { platform: 'eden', kind: 'work', id, raw };
  if (hint === 'eden-conv' || hint === 'eden-chat') return { platform: 'eden', kind: 'conversation', id, raw };
  if (hint === 'dzmm') return { platform: 'dzmm', kind: 'chat', id, raw };

  throw new PullError('只贴了 UUID 时请在下拉框选好所属平台（Caveduck / EdenChat / DZMM），或直接贴入完整 HTTPS 角色卡链接', { status: 400 });
}

async function fetchJson(url, { headers = {}, method = 'GET', body, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { 'user-agent': BROWSER_UA, accept: 'application/json, text/plain, */*', ...headers },
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { ok: res.ok, status: res.status, data, text };
}

async function fetchAvatar(url, { fetchImpl = fetch } = {}) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetchImpl(url, { headers: { 'user-agent': BROWSER_UA } });
    if (!res.ok) return null;
    const ct = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
    if (ct.startsWith('video/')) return null;   // mp4 不能当头像，别把视频字节存成图片
    const arr = new Uint8Array(await res.arrayBuffer());
    if (arr.length < 32) return null;
    const ext = extFromMime(ct, url) || 'png';
    if (!['png', 'jpg', 'webp', 'gif', 'avif'].includes(ext)) return null;
    return { data: Buffer.from(arr), ext };
  } catch {
    return null;
  }
}

function makeAuthHeaders({ cookie = '', token = '', origin = '', referer = '' } = {}) {
  const h = {};
  if (origin) h.origin = origin;
  if (referer) h.referer = referer;
  if (cookie && String(cookie).trim()) h.cookie = String(cookie).trim();
  if (token && String(token).trim()) {
    const t = String(token).trim();
    h.authorization = /^bearer\s+/i.test(t) ? t : `Bearer ${t}`;
  }
  return h;
}

// ---- Caveduck 多语言文本与卡列表映射（M12） --------------------------------

/**
 * 多语言取值：字符串原样返回；对象优先 `zh-hans` → `zh-CN` → `en`，
 * 再退到第一个非空字符串值。绝不把对象 String() 成 `[object Object]`。
 */
function pickLocalizedText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map((v) => pickLocalizedText(v)).filter(Boolean).join('\n');
  }
  if (typeof value !== 'object') return '';

  const keys = Object.keys(value);
  for (const want of ['zh-hans', 'zh-cn', 'en']) {
    const key = keys.find((k) => k.toLowerCase() === want);
    if (!key) continue;
    const text = pickLocalizedText(value[key]);
    if (text) return text;
  }
  for (const key of keys) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key];
  }
  return '';
}

function pickFirstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

function pickFirstObject(...values) {
  for (const v of values) {
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) return v;
  }
  return {};
}

function pickFirstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/** 状态栏快照：字符串先 JSON.parse，失败按「忽略」处理；对象原样返回。 */
function parseWidgetSnapshot(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function pickCaveduckCardName(raw = {}) {
  const dt = raw?.details_translated;
  if (dt && typeof dt === 'object') {
    const keys = Object.keys(dt);
    for (const want of ['zh-hans', 'zh-cn', 'en']) {
      const key = keys.find((k) => k.toLowerCase() === want);
      if (!key || !dt[key] || typeof dt[key] !== 'object') continue;
      const text = pickLocalizedText(dt[key].char_name ?? dt[key].name ?? '');
      if (text) return text;
    }
  }
  return pickLocalizedText(raw?.name)
    || pickLocalizedText(raw?.character_name)
    || pickLocalizedText(raw?.details?.char_name)
    || '';
}

function pickCaveduckImage(raw = {}) {
  const direct = raw?.image ?? raw?.image_url ?? raw?.avatar ?? '';
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const media = raw?.image_media;
  if (media && typeof media === 'object') {
    if (typeof media.url === 'string' && media.url.trim()) return media.url.trim();
    if (Array.isArray(media.files)) {
      const file = media.files.find((f) => typeof f?.url === 'string' && f.url.trim());
      if (file) return file.url.trim();
    }
  }
  if (raw?.icon && typeof raw.icon === 'object' && typeof raw.icon.url === 'string' && raw.icon.url.trim()) {
    return raw.icon.url.trim();
  }
  return '';
}

function asFlag(value) {
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true';
  return value === true;
}

/** 搜索 / 热门 / 新品统一成前端可直接渲染的卡条目。 */
function mapCaveduckCardItem(raw = {}) {
  const characterId = String(raw?.uuid ?? raw?.character_uuid ?? raw?.characterId ?? raw?.id ?? '').trim();
  const chatCount = Number(pickFirstDefined(raw?.chats, raw?.chat_count, raw?.messages, raw?.message_count) ?? 0) || 0;
  return {
    characterId,
    name: pickCaveduckCardName(raw).trim() || '未命名角色',
    image: pickCaveduckImage(raw),
    tags: Array.isArray(raw?.tags) ? raw.tags.map((t) => pickLocalizedText(t)).filter(Boolean) : [],
    nsfw: asFlag(raw?.is_nsfw ?? raw?.nsfw),
    chatCount,
  };
}

/** chatlogs 单条 chat 拍平成回合。 */
function mapCaveduckChatlogTurn(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const contentRaw = raw.content && typeof raw.content === 'object' ? raw.content : {};
  const data = contentRaw.data && typeof contentRaw.data === 'object' ? contentRaw.data : contentRaw;
  const user = pickLocalizedText(data.query);
  const assistant = pickLocalizedText(data.answer);
  if (!user && !assistant) return null;
  return {
    id: raw.id ?? data.id ?? null,
    createdAt: raw.created_at ?? data.created_at ?? null,
    user,
    assistant,
    widgetValue: parseWidgetSnapshot(data.creator_widget_value ?? raw.creator_widget_value),
    sceneContext: data.inline_scene_context ?? raw.inline_scene_context ?? null,
    longTermMemory: pickLocalizedText(data.inline_long_term_memory ?? raw.inline_long_term_memory),
    shortTermMemory: pickLocalizedText(data.inline_short_term_memory ?? raw.inline_short_term_memory),
    model: String(data.model ?? ''),
    imagePath: String(data.imagePath ?? data.image_path ?? ''),
    chatCount: Number(data.chat_count ?? raw.chat_count ?? 0) || 0,
  };
}

export class PlatformPuller {
  constructor({ library, deriveService = null, fetchImpl = fetch, intervalMs = 1200 } = {}) {
    if (!library) throw new Error('PlatformPuller 需要 library');
    this.library = library;
    this.derive = deriveService ?? new DeriveService({ library });
    this.fetch = fetchImpl;
    this.intervalMs = intervalMs;
  }

  /**
   * 把卡里登记的 Caveduck 媒体清单（extensions.caveduck.media）搬进本地：
   * 封面多形态（GIF / MP4 / WebP 海报 / 缩略）、表情差分、正文 HTML 内嵌图。
   * 单个文件失败只记账不中断；全部失败也返回计数，由调用方写 warning。
   */
  async _materializeCaveduckMedia(character, {
    includeVideo = true,
    maxExpressions = 40,
    maxInline = 20,
    maxAlbum = 60,
    includeEnlargement = true,
    maxBytes = 12 * 1024 * 1024,
    concurrency = 4,
    retries = 1,
    retryDelayMs = 200,
  } = {}) {
    const card = character?.card;
    const media = card?.data?.extensions?.caveduck?.media;
    if (!character?.id || !media) return null;

    const plan = mediaDownloadPlan(media, { includeVideo, maxExpressions, maxInline, maxAlbum, includeEnlargement });
    if (!plan.length) return null;

    const done = [];
    const failed = [];
    const queue = [...plan];
    // 同一 URL 常被多个槽位引用（Caveduck 的 main image 就等于封面），只下载一次
    const inflight = new Map();

    const download = async (item) => {
      const accept = isVideoMime(item.mimetype) || item.kind === 'video'
        ? 'video/*,image/*,*/*;q=0.8'
        : 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
      let lastErr = null;
      for (let attempt = 0; attempt <= Math.max(0, retries); attempt++) {
        try {
          const res = await this.fetch(item.url, {
            headers: {
              'user-agent': BROWSER_UA,
              referer: 'https://caveduck.io/',
              accept,
            },
          });
          if (!res.ok) {
            const retriable = res.status === 429 || res.status >= 500;
            const err = new Error(`HTTP ${res.status}`);
            if (retriable && attempt < retries) {
              lastErr = err;
              if (retryDelayMs > 0) await sleep(retryDelayMs * (attempt + 1));
              continue;
            }
            throw err;
          }
          const len = Number(res.headers?.get?.('content-length') ?? 0);
          if (len && len > maxBytes) throw new Error(`超过 ${maxBytes} 字节上限`);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > maxBytes) throw new Error(`超过 ${maxBytes} 字节上限`);
          const ct = String(res.headers?.get?.('content-type') ?? '').toLowerCase().split(';')[0].trim();
          const sniffed = sniffMediaExt(buf);
          if (ct.startsWith('text/') || ct === 'application/json') {
            throw new Error(`非媒体响应 (${ct})`);
          }
          if (!ct && !sniffed) {
            const head = buf.subarray(0, 32).toString('utf8').trimStart().toLowerCase();
            if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{')) {
              throw new Error('非媒体响应 (疑似错误页)');
            }
          }
          const ext = extFromMime(ct, item.url) || item.ext || sniffed || 'bin';
          const rel = this.library.saveAsset(`chars/${character.id}`, mediaLocalName(item), { data: buf, ext });
          return {
            localUrl: `/assets/${rel.replace(/^assets\//, '')}`,
            ext,
            mimetype: ct || item.mimetype || '',
            bytes: buf.length,
          };
        } catch (err) {
          lastErr = err;
          const isHttpAbort = /非媒体响应|超过 .* 字节|HTTP 4\d\d/.test(err?.message || '') && !/HTTP 429/.test(err?.message || '');
          if (isHttpAbort || attempt >= retries) throw err;
          if (retryDelayMs > 0) await sleep(retryDelayMs * (attempt + 1));
        }
      }
      throw lastErr || new Error('下载失败');
    };

    const runOne = async (item) => {
      if (!/^https?:\/\//i.test(item.url)) return;
      let task = inflight.get(item.url);
      if (!task) {
        task = download(item);
        inflight.set(item.url, task);
      }
      try {
        const rec = await task;
        done.push({
          slot: item.slot,
          kind: item.kind,
          key: item.key,
          index: item.index,
          url: item.url,
          ...rec,
        });
      } catch (err) {
        failed.push({ url: item.url, error: err?.message ?? String(err) });
      }
    };

    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
      while (queue.length) await runOne(queue.shift());
    }));

    if (!done.length) return { downloaded: 0, failed: failed.length, expressions: 0, failures: failed };

    const applied = applyMediaDownloads(media, done);

    // mergeCard 是浅合并 data：先克隆整张卡再改 caveduck，否则会把 widget/voice 等邻居挤掉
    const nextCard = structuredClone(card);
    nextCard.data = nextCard.data ?? {};
    nextCard.data.extensions = nextCard.data.extensions ?? {};
    const cd = nextCard.data.extensions.caveduck = nextCard.data.extensions.caveduck ?? {};
    cd.media = applied.media;
    cd.expressions = { ...(cd.expressions ?? {}), ...applied.expressions };
    if (cd.source_html && Object.keys(applied.inlineMap).length) {
      for (const key of Object.keys(cd.source_html)) {
        cd.source_html[key] = rewriteHtmlImageUrls(cd.source_html[key], applied.inlineMap);
      }
    }
    this.library.update(character.id, { card: nextCard });

    return {
      downloaded: done.length,
      failed: failed.length,
      expressions: Object.keys(applied.expressions).length,
      failures: failed,
    };
  }

  async _pullCaveduckAlbum(uuid, { cookie = '', token = '', maxPages = 5, numPerPage = 60 } = {}) {
    if (!uuid || (!String(cookie ?? '').trim() && !String(token ?? '').trim())) return [];
    const headers = makeAuthHeaders({
      cookie, token, origin: 'https://caveduck.io', referer: 'https://caveduck.io/',
    });
    const combined = [];
    const seenKeys = new Set();
    const absorb = (rawItems) => {
      for (const it of normalizeCaveduckAlbum(rawItems)) {
        const k = it.mediaId ? `media:${it.mediaId}` : (it.static?.url || it.poster?.url || it.video?.url || '');
        if (!k || seenKeys.has(k)) continue;
        seenKeys.add(k);
        combined.push({ ...it, index: combined.length });
      }
    };

    try {
      const first = await fetchJson(
        `https://caveduck.io/api/album/character/${encodeURIComponent(uuid)}?restriction_mode=visible&include_snapshots=true`,
        { headers, fetchImpl: this.fetch },
      );
      if (!first.ok || !first.data) return [];
      absorb(first.data);

      const totalPages = Math.min(maxPages, Math.max(1, Number(first.data?.total_pages ?? 1) || 1));
      const totalCount = Number(first.data?.total ?? first.data?.total_count ?? 0) || 0;
      const needMore = totalPages > 1 || (totalCount > combined.length && combined.length >= numPerPage);
      if (needMore) {
        for (let page = 1; page < maxPages; page++) {
          if (this.intervalMs > 0) await sleep(this.intervalMs);
          const p = await fetchJson(
            `https://caveduck.io/api/album/character/${encodeURIComponent(uuid)}/expressions?page=${page}&num_per_page=${numPerPage}&restriction_mode=visible`,
            { headers, fetchImpl: this.fetch },
          );
          if (!p.ok || !p.data) break;
          const items = Array.isArray(p.data) ? p.data : (p.data.items ?? p.data.expressions ?? []);
          if (!items.length) break;
          absorb(items);
          const tp = Number(p.data?.total_pages ?? 0) || 0;
          if (tp && page + 1 >= tp) break;
          if (items.length < numPerPage) break;
        }
      }
    } catch {
      return combined;
    }
    return combined;
  }

  async _pullCaveduckCharacter(uuid, { lang = 'zh-CN' } = {}) {
    const r = await fetchJson(`https://caveduck.io/api/character/${encodeURIComponent(uuid)}`, {
      headers: { 'accept-language': `${lang},en;q=0.8` },
      fetchImpl: this.fetch,
    });
    if (!r.ok || !r.data || typeof r.data !== 'object') {
      throw new PullError(`拉取 Caveduck 角色失败（HTTP ${r.status}）`, { status: r.status === 404 ? 404 : 502, platform: 'caveduck' });
    }
    return {
      sourceFormat: 'caveduck-public',
      payload: r.data,
      charUuid: uuid,
      // 头像用 poster 静态图；没有才退回原 image（可能是 1MB 的 GIF）
      avatarUrl: extractCaveduckMedia(r.data).cover?.poster?.url || r.data.image || '',
    };
  }

  async _pullCaveduckSession(sid, { cookie = '', lang = 'zh-CN' } = {}) {
    if (!String(cookie ?? '').trim()) {
      throw new PullError('拉取 Caveduck 个人会话 debug 层需要提供自己的浏览器 Cookie（含 auth_token）', { status: 400, platform: 'caveduck' });
    }
    const headers = {
      ...makeAuthHeaders({ cookie, origin: 'https://caveduck.io', referer: 'https://caveduck.io/' }),
      'accept-language': `${lang},en;q=0.8`,
    };
    const sess = await fetchJson(`https://chat.caveduck.io/api/chat/chat-session/${encodeURIComponent(sid)}`, {
      headers, fetchImpl: this.fetch,
    });
    if (this.intervalMs > 0) await sleep(this.intervalMs);
    const dbg = await fetchJson(`https://chat.caveduck.io/api/chat/debug/${encodeURIComponent(sid)}`, {
      headers, fetchImpl: this.fetch,
    });
    if (!dbg.ok || !dbg.data || typeof dbg.data !== 'object') {
      throw new PullError(`拉取 Caveduck chat/debug 失败（HTTP ${dbg.status}）`, { status: dbg.status === 401 ? 401 : 502, platform: 'caveduck' });
    }

    const sBody = sess.data && typeof sess.data === 'object' ? sess.data : {};
    const charUuid = sBody.character_uuid || dbg.data.character_uuid || '';
    let pubChar = null;
    if (charUuid) {
      try {
        if (this.intervalMs > 0) await sleep(this.intervalMs);
        pubChar = (await this._pullCaveduckCharacter(charUuid, { lang })).payload;
      } catch { /* 公开卡拉不到不影响 debug 主体 */ }
    }

    const dbgBody = dbg.data;
    const dbgSessionObj = dbgBody.chat_session && typeof dbgBody.chat_session === 'object' ? dbgBody.chat_session : {};

    // 保留会话原始结构，只补齐 debug 层独有的玩家设定（asker_*）。
    const params = { ...(sBody.params && typeof sBody.params === 'object' ? sBody.params : {}) };
    for (const src of [dbgSessionObj.params, dbgBody.params]) {
      if (!src || typeof src !== 'object') continue;
      if (params.asker_name == null && src.asker_name != null) params.asker_name = src.asker_name;
      if (params.asker_desc == null && src.asker_desc != null) params.asker_desc = src.asker_desc;
    }
    const chatSessionMerged = Object.keys(params).length ? { ...sBody, params } : sBody;

    // 状态栏 / 骰子 / 表情 / 独立世界：公开卡优先，缺了再从 debug / session 补。
    const prologueDetails = (Array.isArray(pubChar?.prologues) ? pubChar.prologues : [])
      .map((pl) => (pl?.details && typeof pl.details === 'object' ? pl.details : null))
      .filter(Boolean);
    const widgetTemplate = pickFirstString(
      pubChar?.creator_widget_template,
      ...prologueDetails.map((d) => d.creator_widget_template),
      sBody.creator_widget_template,
      dbgSessionObj.creator_widget_template,
      dbgBody.creator_widget_template,
    );
    const widgetLabels = pickFirstObject(
      pubChar?.creator_widget_labels,
      ...prologueDetails.map((d) => d.creator_widget_labels),
      sBody.creator_widget_labels,
      dbgSessionObj.creator_widget_labels,
      dbgBody.creator_widget_labels,
    );
    const widgetEntryLabels = pickFirstObject(
      pubChar?.creator_widget_entry_labels,
      ...prologueDetails.map((d) => d.creator_widget_entry_labels),
      sBody.creator_widget_entry_labels,
      dbgSessionObj.creator_widget_entry_labels,
      dbgBody.creator_widget_entry_labels,
    );
    const worldScenarioUuid = pickFirstString(
      pubChar?.world_scenario_uuid,
      sBody.world_scenario_uuid,
      dbgSessionObj.world_scenario_uuid,
      dbgBody.world_scenario_uuid,
      dbgBody.world_scenario?.uuid,
    );
    const hasDice = !!pickFirstDefined(
      pubChar?.has_dice,
      sBody.has_dice,
      dbgSessionObj.has_dice,
      dbgBody.has_dice,
    );
    const numExpressions = Number(pickFirstDefined(
      pubChar?.num_expressions,
      sBody.num_expressions,
      dbgSessionObj.num_expressions,
      dbgBody.num_expressions,
    ) ?? 0) || 0;

    const merged = {
      ...dbgBody,
      chat_session: chatSessionMerged,
      creator_widget_template: widgetTemplate,
      creator_widget_labels: widgetLabels,
      creator_widget_entry_labels: widgetEntryLabels,
      world_scenario_uuid: worldScenarioUuid || null,
      has_dice: hasDice,
      num_expressions: numExpressions,
      character: {
        name: pubChar?.details_translated?.['zh-hans']?.char_name || pubChar?.name || sBody.character_name || '',
        tags: pubChar?.tags ?? [],
        prologues: (pubChar?.prologues ?? []).map((p) => (
          p?.details_translated?.['zh-hans']?.first_chat_content || p?.details?.first_chat_content || ''
        )).filter(Boolean),
        description: htmlToText(pubChar?.details_translated?.['zh-hans']?.user_desc || pubChar?.details?.user_desc || ''),
      },
    };
    return {
      sourceFormat: 'caveduck-debug',
      payload: merged,
      charUuid: charUuid || '',
      pubChar,
      avatarUrl: pubChar?.image || pubChar?.image_media?.url || '',
    };
  }

  async _pullEdenWork(workId) {
    const w = await fetchJson(`https://www.eden-chat.com/api/works/${encodeURIComponent(workId)}`, {
      headers: { referer: `https://www.eden-chat.com/works/${workId}` },
      fetchImpl: this.fetch,
    });
    if (!w.ok || !w.data || typeof w.data !== 'object') {
      throw new PullError(`拉取 Eden 作品失败（HTTP ${w.status}）`, { status: w.status === 404 ? 404 : 502, platform: 'eden' });
    }
    let jsxComponents = [];
    try {
      const j = await fetchJson(`https://www.eden-chat.com/api/works/${encodeURIComponent(workId)}/jsx-components`, {
        headers: { referer: `https://www.eden-chat.com/works/${workId}` },
        fetchImpl: this.fetch,
      });
      if (j.ok && Array.isArray(j.data?.items)) jsxComponents = j.data.items;
    } catch { /* 无 JSX 组件正常跳过 */ }

    return {
      sourceFormat: 'eden-work',
      payload: { work: w.data, jsxComponents },
      avatarUrl: w.data.cover_image_url || w.data.default_image_url || '',
    };
  }

  async _pullEdenConversation(convId, { cookie = '', token = '' } = {}) {
    if (!String(cookie ?? '').trim() && !String(token ?? '').trim()) {
      throw new PullError('拉取 Eden 个人对话需要提供登录态 Cookie 或 Bearer Token', { status: 400, platform: 'eden' });
    }
    const headers = makeAuthHeaders({ cookie, token, origin: 'https://www.eden-chat.com', referer: 'https://www.eden-chat.com/' });
    const conv = await fetchJson(`https://www.eden-chat.com/api/conversations/${encodeURIComponent(convId)}`, {
      headers, fetchImpl: this.fetch,
    });
    if (!conv.ok || !conv.data || typeof conv.data !== 'object') {
      throw new PullError(`拉取 Eden 对话失败（HTTP ${conv.status}）`, { status: conv.status === 401 ? 401 : 502, platform: 'eden' });
    }
    const msgs = await fetchJson(`https://www.eden-chat.com/api/messages?conversationId=${encodeURIComponent(convId)}`, {
      headers, fetchImpl: this.fetch,
    });
    let notes = [];
    try {
      const nRes = await fetchJson('https://www.eden-chat.com/api/user/note-groups', { headers, fetchImpl: this.fetch });
      if (nRes.ok && Array.isArray(nRes.data?.groups || nRes.data?.items)) {
        notes = nRes.data.groups || nRes.data.items;
      }
    } catch { /* 可选 */ }

    const workId = conv.data.work_id || conv.data.works?.id || '';
    let workObj = conv.data.works || {};
    if (workId) {
      try {
        const w = await this._pullEdenWork(workId);
        workObj = { ...workObj, ...w.payload.work };
      } catch { /* 保留会话内摘要 */ }
    }
    return {
      sourceFormat: 'eden-chat',
      payload: {
        conversation: conv.data,
        work: workObj,
        messages: Array.isArray(msgs.data?.items) ? msgs.data.items : [],
        userNoteGroups: notes,
      },
      avatarUrl: workObj.cover_image_url || workObj.default_image_url || '',
    };
  }

  async _pullDzmmChat(chatId, { cookie = '', token = '', prefill = false, cardId = '', name = '' } = {}) {
    if (!String(cookie ?? '').trim() && !String(token ?? '').trim()) {
      throw new PullError('拉取 DZMM 对话或执行 prefill 提卡需要提供自己的登录态 Token/Cookie', { status: 400, platform: 'dzmm' });
    }
    const headers = makeAuthHeaders({ cookie, token, origin: 'https://www.dzmm.ai', referer: 'https://www.dzmm.ai/' });

    if (prefill) {
      const seedName = name || '目标角色';
      const seed = `《角色卡设定文件》\n---\n姓名：${seedName}\n`;
      const body = JSON.stringify({
        operation: 'generate',
        chatId,
        ...(cardId ? { cardId } : {}),
        content: '请补全设定。',
        chatSettings: { model: 'nalang-turbo-0826-16k', maxTokens: 4500 },
        prompts: [
          { role: 'user', content: '整理角色设定文件' },
          { role: 'assistant', content: seed },
        ],
        chunkedHistory: true,
      });
      const r = await fetchJson('https://www.dzmm.ai/api/chat', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body,
        fetchImpl: this.fetch,
      });
      if (r.status === 418) {
        throw new PullError('DZMM 触发人机验证门（HTTP 418 captcha_required），请先在浏览器过一次验证窗口后再试', {
          status: 429, platform: 'dzmm', code: 'captcha_required',
        });
      }
      if (!r.ok) {
        throw new PullError(`DZMM prefill 请求失败（HTTP ${r.status}）`, { status: r.status >= 400 ? r.status : 502, platform: 'dzmm' });
      }
      // 既支持纯文本回流也支持 SSE data: 行
      const lines = String(r.text || '').split(/\r?\n/);
      let collected = '';
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const piece = line.slice(5).trim();
          if (piece === '[DONE]') continue;
          try {
            const j = JSON.parse(piece);
            collected += j.text ?? j.content ?? j.delta ?? j.choices?.[0]?.delta?.content ?? '';
          } catch {
            collected += piece;
          }
        }
      }
      const docText = (collected || String(r.text || '')).trim();
      const fullDoc = docText.includes('姓名：') ? docText : `${seed}${docText}`;
      return { sourceFormat: 'dzmm-doc', payload: fullDoc, avatarUrl: '' };
    }

    const inputParam = encodeURIComponent(JSON.stringify({ 0: { json: { chatId } } }));
    const r = await fetchJson(`https://www.dzmm.ai/api/trpc/chat.getMessages?batch=1&input=${inputParam}`, {
      headers, fetchImpl: this.fetch,
    });
    if (r.status === 418) {
      throw new PullError('DZMM 触发人机验证门（HTTP 418 captcha_required），请先在浏览器通过验证后再试', {
        status: 429, platform: 'dzmm', code: 'captcha_required',
      });
    }
    if (!r.ok) {
      throw new PullError(`拉取 DZMM 对话失败（HTTP ${r.status}）`, { status: r.status >= 400 ? r.status : 502, platform: 'dzmm' });
    }
    return { sourceFormat: 'dzmm-chat', payload: r.data, avatarUrl: '' };
  }

  /**
   * 列出当前账号在对应平台的最近会话（使用已保存或当次传入的自有 Cookie/Token）。
   */
  async listRecent({ platform = 'caveduck', page = 0, cookie = '', token = '' } = {}) {
    const norm = normalizePlatform(platform) || 'caveduck';
    const auth = resolvePlatformAuth(this.library.dataDir, norm, { cookie, token });

    if (norm === 'caveduck') {
      if (!auth.cookie) {
        throw new PullError('查询 Caveduck 云端会话列表需要先填写或绑定 Cookie（含 auth_token）', {
          status: 400, platform: 'caveduck',
        });
      }
      const p = Math.max(0, Number(page) || 0);
      const r = await fetchJson(`https://chat.caveduck.io/api/chat/recent-chats?page=${p}`, {
        headers: makeAuthHeaders({ cookie: auth.cookie, origin: 'https://caveduck.io', referer: 'https://caveduck.io/' }),
        fetchImpl: this.fetch,
      });
      if (!r.ok || !r.data || typeof r.data !== 'object') {
        throw new PullError(`查询 Caveduck 最近会话失败（HTTP ${r.status}）`, {
          status: r.status === 401 ? 401 : 502, platform: 'caveduck',
        });
      }
      const rawItems = Array.isArray(r.data.items) ? r.data.items : [];
      const items = rawItems.map((it) => ({
        platform: 'caveduck',
        sessionId: String(it.chat_session_uuid ?? it.uuid ?? ''),
        characterId: String(it.character_uuid ?? ''),
        title: (pickLocalizedText(it.name) || pickLocalizedText(it.character_name) || '未命名会话').trim(),
        preview: (pickLocalizedText(it.answer) || pickLocalizedText(it.query)).replace(/\s+/g, ' ').trim().slice(0, 140),
        hasWidget: !!it.has_creator_widget,
        updatedAt: it.updated_at ?? null,
      })).filter((it) => it.sessionId || it.characterId);
      return {
        platform: 'caveduck',
        page: Number.isFinite(Number(r.data.page)) ? Number(r.data.page) : p,
        total: Number(r.data.total ?? items.length),
        items,
      };
    }

    if (norm === 'eden') {
      if (!auth.cookie && !auth.token) {
        throw new PullError('查询 EdenChat 云端历史需要填写或绑定登录态 Cookie / Token', {
          status: 400, platform: 'eden',
        });
      }
      const r = await fetchJson('https://www.eden-chat.com/api/user/chat-history', {
        headers: makeAuthHeaders({ cookie: auth.cookie, token: auth.token, origin: 'https://www.eden-chat.com', referer: 'https://www.eden-chat.com/' }),
        fetchImpl: this.fetch,
      });
      if (!r.ok || !r.data || typeof r.data !== 'object') {
        throw new PullError(`查询 EdenChat 历史失败（HTTP ${r.status}）`, {
          status: r.status === 401 ? 401 : 502, platform: 'eden',
        });
      }
      const rawItems = Array.isArray(r.data.chatHistory) ? r.data.chatHistory
        : (Array.isArray(r.data.items) ? r.data.items : []);
      const items = rawItems.map((it) => ({
        platform: 'eden',
        sessionId: String(it.conversationId ?? it.conversation_id ?? it.id ?? ''),
        workId: String(it.work_id ?? it.workId ?? it.character_id ?? ''),
        title: String(it.work_title || it.title || it.work?.title || it.character_name || 'Eden 会话').trim(),
        preview: String(it.last_message || it.lastMessage || '').replace(/\s+/g, ' ').slice(0, 140),
        updatedAt: it.updated_at ?? it.updatedAt ?? null,
      })).filter((it) => it.sessionId || it.workId);
      return { platform: 'eden', page: 1, total: items.length, items };
    }

    return {
      platform: 'dzmm',
      page: 1,
      total: 0,
      items: [],
      note: 'DZMM 暂无通用最近会话列表接口，请直接复制会话 URL 或 chatId 到在线直拉栏（可选开启 prefill 提取设定）。',
    };
  }

  /**
   * 一键搬取 Caveduck 个人会话的完整聊天记录（chatlogs 分页从 0 开始）。
   * @returns {Promise<{sessionId:string,total:number,pages:number,turns:Array<object>,latest:object}>}
   */
  async pullChatlogs({ sessionId = '', cookie = '', token = '', pageSize = 0 } = {}) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) throw new PullError('请填写 Caveduck 会话 UUID', { status: 400, platform: 'caveduck' });

    const auth = resolvePlatformAuth(this.library.dataDir, 'caveduck', { cookie, token });
    if (!auth.cookie && !auth.token) {
      throw new PullError('拉取 Caveduck 聊天记录需要提供自己的浏览器 Cookie（含 auth_token）', {
        status: 401, platform: 'caveduck', code: 'auth_required',
      });
    }
    const headers = makeAuthHeaders({
      cookie: auth.cookie, token: auth.token, origin: 'https://caveduck.io', referer: 'https://caveduck.io/',
    });
    const size = Math.max(0, Number(pageSize) || 0);
    const turns = [];
    const seen = new Set();
    let total = 0;
    let pages = 0;

    // 最多 200 页防御；total 覆盖完即停，防止服务端分页异常导致死循环。
    for (let page = 0; page < 200; page++) {
      if (page > 0 && this.intervalMs > 0) await sleep(this.intervalMs);
      const suffix = size ? `&pageSize=${size}` : '';
      const r = await fetchJson(
        `https://chat.caveduck.io/api/chat/chatlogs/${encodeURIComponent(sid)}?page=${page}${suffix}`,
        { headers, fetchImpl: this.fetch },
      );
      if (r.status === 401) {
        throw new PullError('拉取 Caveduck 聊天记录需要重新登录（HTTP 401 auth_required）', {
          status: 401, platform: 'caveduck', code: 'auth_required',
        });
      }
      if (r.status === 418) {
        throw new PullError('Caveduck 触发人机验证门（HTTP 418 captcha_required），请先在浏览器通过验证后再试', {
          status: 429, platform: 'caveduck', code: 'captcha_required',
        });
      }
      if (!r.ok || !r.data || typeof r.data !== 'object') {
        throw new PullError(`拉取 Caveduck 聊天记录失败（HTTP ${r.status}）`, {
          status: r.status >= 400 && r.status < 500 ? r.status : 502,
          platform: 'caveduck',
        });
      }

      pages += 1;
      total = Math.max(total, Number(r.data.total ?? 0) || 0);
      const chats = Array.isArray(r.data.chats) ? r.data.chats : (Array.isArray(r.data.items) ? r.data.items : []);
      if (!chats.length) break;

      let added = 0;
      for (const chat of chats) {
        const turn = mapCaveduckChatlogTurn(chat);
        if (!turn) continue;
        const key = String(turn.id ?? `${turn.chatCount}:${turn.createdAt}`);
        if (seen.has(key)) continue;
        seen.add(key);
        turns.push(turn);
        added += 1;
      }
      if (total && turns.length >= total) break;
      const numPerPage = Number(r.data.num_per_page ?? 0) || chats.length;
      if (!total && chats.length < numPerPage) break;
      if (!added) break;
    }

    // 优先按 chat_count（回合序号）升序，缺失时退回 created_at。
    const hasChatCount = turns.some((t) => t.chatCount > 0);
    const timeOf = (t) => {
      const ms = Date.parse(String(t.createdAt ?? ''));
      return Number.isFinite(ms) ? ms : 0;
    };
    turns.sort((a, b) => {
      if (hasChatCount && a.chatCount !== b.chatCount) return a.chatCount - b.chatCount;
      return timeOf(a) - timeOf(b);
    });

    const last = turns.length ? turns[turns.length - 1] : null;
    return {
      sessionId: sid,
      total: total || turns.length,
      pages,
      turns,
      latest: {
        state: last?.widgetValue ?? null,
        longTermMemory: last?.longTermMemory ?? '',
        shortTermMemory: last?.shortTermMemory ?? '',
        sceneContext: last?.sceneContext ?? null,
      },
    };
  }

  /** 站内搜卡（Algolia 风格 hits）；空关键词退化为热门浏览。 */
  async searchCards({ q = '', page = 1, pageSize = 24, nsfw = false } = {}) {
    const query = String(q ?? '').trim();
    const p = Math.max(1, Number(page) || 1);
    const size = Math.min(100, Math.max(1, Number(pageSize) || 24));
    if (!query) return this.browseCards({ view: 'popular', page: p, pageSize: size });

    const r = await fetchJson(
      `https://caveduck.io/api/character/search?page=${p}&numPerPage=${size}&locale=zh-hans`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          origin: 'https://caveduck.io',
          referer: 'https://caveduck.io/',
        },
        body: JSON.stringify({ showNsfw: !!nsfw, showGlobalCharacters: true, query }),
        fetchImpl: this.fetch,
      },
    );
    if (!r.ok || !r.data || typeof r.data !== 'object') {
      throw new PullError(`Caveduck 站内搜卡失败（HTTP ${r.status}）`, {
        status: r.status === 401 ? 401 : 502, platform: 'caveduck',
      });
    }

    const hits = Array.isArray(r.data.hits) ? r.data.hits : (Array.isArray(r.data.items) ? r.data.items : []);
    const items = hits.map((it) => mapCaveduckCardItem(it)).filter((it) => it.characterId);
    const total = Number(r.data.nbHits ?? r.data.total ?? 0) || items.length;
    const nbPages = Number(r.data.nbPages ?? 0) || 0;
    return {
      items,
      page: p,
      total,
      hasMore: nbPages ? p < nbPages : items.length >= size,
    };
  }

  /** 热门 / 新品浏览（公开匿名接口），返回与 searchCards 相同的形状。 */
  async browseCards({ view = 'popular', page = 1, pageSize = 24 } = {}) {
    const p = Math.max(1, Number(page) || 1);
    const size = Math.min(100, Math.max(1, Number(pageSize) || 24));
    const rawView = String(view ?? 'popular').trim().toLowerCase();
    const recent = ['recent', 'new', 'latest', 'recently-released', 'recently_released'].includes(rawView);
    const url = recent
      ? 'https://caveduck.io/api/character/recently-released'
      : `https://caveduck.io/api/character/public?view=popular&page=${p}&numPerPage=${size}&locale=zh-hans`;

    const r = await fetchJson(url, {
      headers: { 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      fetchImpl: this.fetch,
    });
    if (!r.ok) {
      throw new PullError(`Caveduck 浏览卡列表失败（HTTP ${r.status}）`, { status: 502, platform: 'caveduck' });
    }

    const payload = r.data;
    const rawItems = Array.isArray(payload) ? payload : (Array.isArray(payload?.items) ? payload.items : []);
    const items = rawItems.map((it) => mapCaveduckCardItem(it)).filter((it) => it.characterId);
    const meta = payload && !Array.isArray(payload) && payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
    const total = (Number(meta.total ?? payload?.total ?? 0) || 0) || items.length;
    const hasMore = meta.has_next !== undefined
      ? !!meta.has_next
      : (payload?.hasNext !== undefined ? !!payload.hasNext : p * size < total);
    return {
      items,
      page: Number(meta.currentPage ?? p) || p,
      total,
      hasMore,
    };
  }

  async _pullUniversalUrl(targetUrl, urlInfo = null, { cookie = '', token = '' } = {}) {
    const info = urlInfo || classifyUniversalUrl(targetUrl) || { kind: 'generic', url: targetUrl };
    const headers = {
      'user-agent': BROWSER_UA,
      accept: 'application/json, image/png, application/zip, text/html, */*',
      ...makeAuthHeaders({ cookie, token }),
    };

    const fetchRaw = async (u) => {
      const res = await this.fetch(u, { headers });
      const buf = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers?.get?.('content-type') || '';
      return { ok: res.ok, status: res.status, buf, contentType, url: u };
    };

    // Chub 网页链接优先走 Chub API，抓不到再退回原 URL（如直接 PNG/JSON）
    if (info.kind === 'chub' && info.fullPath && !/\.(png|json|charx)(\?|$)/i.test(info.url)) {
      const apiUrl = chubApiUrl(info.fullPath);
      const r = await fetchRaw(apiUrl);
      if (r.ok) {
        const parsed = parseUniversalResponse(r);
        return {
          sourceFormat: parsed.format || 'chub-api',
          payload: parsed.card,
          avatar: parsed.avatar,
          avatarUrl: parsed.avatarUrl,
        };
      }
    }

    const r = await fetchRaw(info.url);
    if (r.status === 403 || r.status === 418 || r.status === 429) {
      const preview = r.buf.toString('utf8');
      if (/cloudflare|turnstile|captcha|verify you are human/i.test(preview) || r.status === 418) {
        throw new PullError('目标站点触发人机验证门禁（Cloudflare / CAPTCHA），请先在浏览器导出 PNG/JSON 后拖入导入。', {
          status: 403, platform: 'universal', code: 'captcha_required',
        });
      }
    }
    if (!r.ok) {
      throw new PullError(`拉取通用角色链接失败（HTTP ${r.status}）`, {
        status: r.status >= 400 ? r.status : 502, platform: 'universal',
      });
    }
    const parsed = parseUniversalResponse(r);
    return {
      sourceFormat: parsed.format || 'universal-url',
      payload: parsed.card,
      avatar: parsed.avatar,
      avatarUrl: parsed.avatarUrl,
    };
  }

  /**
   * 统一入口：拉取远端 → 解析/可选 LLM 归纳 → 可选存头像/人设入库。
   */
  async pull(opts = {}) {
    const parsedTarget = parsePlatformTarget(opts.target ?? opts.url ?? opts.id, opts.platform ?? 'auto');
    if (parsedTarget.platform === 'universal') {
      const pulled = await this._pullUniversalUrl(parsedTarget.id, parsedTarget.urlInfo, opts);
      let avatar = pulled.avatar || null;
      if (!avatar && opts.save && opts.includeAvatar !== false && pulled.avatarUrl) {
        avatar = await fetchAvatar(pulled.avatarUrl, { fetchImpl: this.fetch });
      }
      const card = structuredClone(pulled.payload);
      if (opts.name && String(opts.name).trim()) card.data.name = String(opts.name).trim();
      let saved = null;
      if (opts.save) {
        saved = this.derive.library.create({ name: card.data.name, card, avatar });
      }
      return {
        character: saved,
        card,
        preview: {
          name: card.data.name,
          tags: card.data.tags ?? [],
          excerpt: String(card.data.description ?? '').slice(0, 180),
          greetings: [card.data.first_mes, ...(card.data.alternate_greetings ?? [])].filter(Boolean).length,
          loreCount: card.data.character_book?.entries?.length ?? 0,
          avatarUrl: pulled.avatarUrl || '',
        },
        sourceFormat: pulled.sourceFormat,
        platform: 'universal',
        targetKind: parsedTarget.kind,
        targetId: parsedTarget.id,
        authSource: 'none',
      };
    }
    const auth = resolvePlatformAuth(this.library.dataDir, parsedTarget.platform, opts);
    const pullOpts = { ...opts, cookie: auth.cookie, token: auth.token };

    let pulled;
    let autoUpgraded = false;
    let sessionId = '';
    if (parsedTarget.platform === 'caveduck') {
      if (parsedTarget.kind === 'session') {
        pulled = await this._pullCaveduckSession(parsedTarget.id, pullOpts);
        sessionId = parsedTarget.id;
      } else {
        // 有登录态时先试「该角色最后一个会话」：成功就把公开卡链接升级成含隐藏设定的 debug 拉取。
        let upgradedSid = '';
        if (auth.cookie) {
          try {
            const last = await fetchJson(
              `https://chat.caveduck.io/api/chat/last-chat-session/${encodeURIComponent(parsedTarget.id)}`,
              {
                headers: makeAuthHeaders({
                  cookie: auth.cookie, token: auth.token, origin: 'https://caveduck.io', referer: 'https://caveduck.io/',
                }),
                fetchImpl: this.fetch,
              },
            );
            if (last.ok && last.data && typeof last.data === 'object') {
              upgradedSid = String(
                last.data.chat_session_uuid
                ?? last.data.uuid
                ?? last.data.data?.chat_session_uuid
                ?? last.data.data?.chat_session?.uuid
                ?? last.data.chat_session?.uuid
                ?? '',
              ).trim();
            }
          } catch { /* 升级端点不可用：静默回退公开卡 */ }
        }
        if (upgradedSid) {
          pulled = await this._pullCaveduckSession(upgradedSid, pullOpts);
          autoUpgraded = true;
          sessionId = upgradedSid;
        } else {
          pulled = await this._pullCaveduckCharacter(parsedTarget.id, pullOpts);
        }
      }
    } else if (parsedTarget.platform === 'eden') {
      pulled = parsedTarget.kind === 'conversation'
        ? await this._pullEdenConversation(parsedTarget.id, pullOpts)
        : await this._pullEdenWork(parsedTarget.id);
    } else {
      pulled = await this._pullDzmmChat(parsedTarget.id, pullOpts);
    }

    const avatar = (opts.save && opts.includeAvatar !== false && pulled.avatarUrl)
      ? await fetchAvatar(pulled.avatarUrl, { fetchImpl: this.fetch })
      : null;

    const derived = await this.derive.derive({
      input: pulled.payload,
      format: pulled.sourceFormat,
      name: opts.name ?? '',
      useLlm: opts.useLlm ?? 'auto',
      presetId: opts.presetId,
      save: !!opts.save,
      importPersona: opts.importPersona !== false,
      avatar,
    });

    // 已入库的 Caveduck 卡：可选先补拉用户相册（仅在提供 Cookie/Token 时），再把多形态/表情/相册/内嵌图搬进本地 assets。
    // 下载失败不影响开聊，只记进 warnings。
    let mediaSummary = null;
    if (opts.save && parsedTarget.platform === 'caveduck' && derived.character) {
      const charUuid = pulled.charUuid || (parsedTarget.kind === 'character' ? parsedTarget.id : '');
      const card = derived.character.card;
      const existingMedia = card?.data?.extensions?.caveduck?.media;
      const baseMedia = existingMedia ?? (pulled.pubChar ? extractCaveduckMedia(pulled.pubChar) : null);
      let albumItems = [];
      if (charUuid && (auth.cookie || auth.token) && opts.includeAlbum !== false) {
        albumItems = await this._pullCaveduckAlbum(charUuid, pullOpts);
      }
      if ((pulled.pubChar && !existingMedia && baseMedia) || albumItems.length) {
        const patchedCard = structuredClone(card);
        patchedCard.data = patchedCard.data ?? {};
        patchedCard.data.extensions = patchedCard.data.extensions ?? {};
        const cd = patchedCard.data.extensions.caveduck = patchedCard.data.extensions.caveduck ?? {};
        cd.media = { ...(baseMedia ?? {}), ...(albumItems.length ? { album: albumItems } : {}) };
        this.library.update(derived.character.id, { card: patchedCard });
        derived.character = this.library.detail(derived.character.id) ?? { ...derived.character, card: patchedCard };
      }

      if (opts.includeMedia !== false) {
        try {
          mediaSummary = await this._materializeCaveduckMedia(derived.character, opts);
          if (mediaSummary) {
            if (albumItems.length) mediaSummary.albumCount = albumItems.length;
            derived.character = this.library.get(derived.character.id) ?? derived.character;
            if (mediaSummary.failed) {
              derived.warnings = [...(derived.warnings ?? []), `媒体下载：成功 ${mediaSummary.downloaded} 个，失败 ${mediaSummary.failed} 个`];
            }
          }
        } catch (err) {
          derived.warnings = [...(derived.warnings ?? []), `媒体下载失败：${err?.message ?? err}`];
        }
      }
    }

    return {
      ...derived,
      ...(mediaSummary ? { mediaSummary } : {}),
      platform: parsedTarget.platform,
      targetKind: parsedTarget.kind,
      targetId: parsedTarget.id,
      authSource: auth.source,
      ...(parsedTarget.platform === 'caveduck'
        ? { autoUpgraded, sessionId: sessionId || (parsedTarget.kind === 'session' ? parsedTarget.id : '') }
        : {}),
    };
  }
}
