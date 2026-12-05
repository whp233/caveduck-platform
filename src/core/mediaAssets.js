// Caveduck「一张图 = 一组媒体文件」的抽取与本地化纯逻辑。
//
// 原站结构（2026-11 实测，uuid 04e63679…）：
//   raw.image                静态图 / GIF 封面
//   raw.image_media.files[]  同一封面的多形态：standard=video/mp4、160x160=video/mp4、poster=image/webp
//   raw.details.expressions[] 每项 { imageName, imagePath(GIF), imageNameInternal(给模型的语义描述),
//                                    isNSFW, isRevealed, isRestricted, media: { files: [...] } }
//   raw.details.user_desc/desc  HTML 富文本，正文里内嵌 <img src> 与 CSS background-image
//   raw.prologues[].title_image_url 开场白标题图（可空）
//
// 本地化 = 把这些文件全部落到 data/assets/chars/<id>/，卡里只存 /assets/... 本地 URL；
// 导出 CHARX 时再从 media.expressions 反向打包成 assets/expressions/<key>.<ext>
// （library.importBytes 已能识别该路径，形成对称的往返）。
import { normalizeEmotionName } from './expressions.js';

export const MEDIA_MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

const SAFE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'mp4', 'webm', 'mov']);

/** content-type 优先，URL 扩展名兜底；jpeg 统一成 jpg。 */
export function extFromMime(mime = '', url = '') {
  const m = String(mime).toLowerCase().split(';')[0].trim();
  if (MEDIA_MIME_EXT[m]) return MEDIA_MIME_EXT[m];
  const ext = /\.([a-z0-9]{2,5})(?:[?#].*)?$/i.exec(String(url))?.[1]?.toLowerCase();
  if (ext && SAFE_EXTS.has(ext)) return ext === 'jpeg' ? 'jpg' : ext;
  return '';
}

export function isVideoMime(mime = '') {
  return /^video\//i.test(String(mime ?? ''));
}

/** 魔数嗅探兜底：CDN 漏 content-type、URL 又没有扩展名时（Caveduck 的 /charim/<uuid> 就是这种）。 */
export function sniffMediaExt(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 6 && b.subarray(0, 3).toString('ascii') === 'GIF') return 'gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  if (b.length >= 4 && b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
  return '';
}

/** 表情键：先过情绪别名表（开心→happy 等），再 slug 成可放进文件名/标签的形式。 */
export function expressionKey(name = '', index = 0) {
  const alias = normalizeEmotionName(String(name ?? ''));
  const slug = alias.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || `expr-${index + 1}`;
}

/** CDN URL 规范化：i.cvdk.io -> cdn.caveduck.io，升级 https，并解包 /cdn-cgi/image/<opts>/... */
export function normalizeCaveduckMediaUrl(raw = '') {
  const s = String(raw ?? '').trim().replace(/&amp;/gi, '&');
  if (!/^https?:\/\//i.test(s)) return s;
  try {
    const u = new URL(s);
    const isCaveduckHost = u.hostname === 'cdn.caveduck.io' || u.hostname === 'i.cvdk.io';
    if (!isCaveduckHost && !u.pathname.startsWith('/cdn-cgi/image/')) return s;
    if (isCaveduckHost) {
      u.hostname = 'cdn.caveduck.io';
      u.protocol = 'https:';
    }
    if (u.pathname.startsWith('/cdn-cgi/image/')) {
      const idx = u.pathname.indexOf('/', 15);
      if (idx > 15 && idx + 1 < u.pathname.length) {
        const inner = u.pathname.slice(idx + 1) + u.search;
        if (/^https?:\/\//i.test(inner)) return normalizeCaveduckMediaUrl(inner);
        return normalizeCaveduckMediaUrl(`${u.origin}/${inner.replace(/^\/+/, '')}`);
      }
    }
    return u.href;
  } catch {
    return s;
  }
}

const IMG_ATTR_RE = /<(?:img|source)\b[^>]*?\b(?:src|data-src|data-original|data-lazy-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SRCSET_ATTR_RE = /<(?:img|source)\b[^>]*?\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi;
const CSS_IMAGE_SET_RE = /image-set\(\s*([^)]+)\)/gi;

/** HTML 里所有 http(s) 图片地址（img/source src/data-src/srcset + CSS url()/image-set），去重保序。 */
export function extractHtmlImageUrls(html = '') {
  const src = String(html ?? '');
  const out = [];
  const push = (raw) => {
    const u = String(raw ?? '').trim().replace(/&amp;/gi, '&');
    if (!/^https?:\/\//i.test(u)) return;
    if (!out.includes(u)) out.push(u);
  };
  const pushSrcset = (raw) => {
    for (const part of String(raw ?? '').split(',')) {
      const candidate = part.trim().split(/\s+/)[0];
      if (candidate) push(candidate);
    }
  };
  for (const m of src.matchAll(IMG_ATTR_RE)) push(m[1] ?? m[2] ?? m[3]);
  for (const m of src.matchAll(SRCSET_ATTR_RE)) pushSrcset(m[1] ?? m[2]);
  for (const m of src.matchAll(CSS_URL_RE)) push(m[1] ?? m[2] ?? m[3]);
  for (const m of src.matchAll(CSS_IMAGE_SET_RE)) {
    for (const u of m[1].matchAll(/["']([^"']+)["']/g)) push(u[1]);
  }
  return out;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 把 HTML 里的远程图片地址替换成本地路径（用于卡内正文的离线渲染）。 */
export function rewriteHtmlImageUrls(html = '', map = {}) {
  let out = String(html ?? '');
  for (const [from, to] of Object.entries(map ?? {})) {
    if (!from || !to || from === to) continue;
    // 只匹配完整 URL，避免 http://x/a.png 误伤 http://x/a.png2；同时兼容 HTML &amp; 转义写法
    const variants = from.includes('&') ? [from, from.replace(/&/g, '&amp;')] : [from];
    for (const target of variants) {
      out = out.replace(new RegExp(`${escapeRe(target)}(?![\\w.\\-])`, 'g'), to);
    }
  }
  return out;
}

function fileEntry(f, mimeFallback = '') {
  if (!f?.url) return null;
  const mimetype = String(f.mimetype ?? mimeFallback ?? '');
  const url = normalizeCaveduckMediaUrl(f.url);
  const entry = { url, mimetype, ext: extFromMime(mimetype, url) };
  if (Number.isFinite(Number(f.width)) && Number(f.width) > 0) entry.width = Number(f.width);
  if (Number.isFinite(Number(f.height)) && Number(f.height) > 0) entry.height = Number(f.height);
  if (Number.isFinite(Number(f.duration)) && Number(f.duration) > 0) entry.duration = Number(f.duration);
  if (f.name) entry.name = String(f.name);
  return entry;
}

/**
 * 从 media.files[]（及可选 enlargement）里按用途挑文件。
 * 注意：原站里 `standard` 在动态封面是 video/mp4，在静态立绘里则是 image/webp，按 mime 区分。
 */
export function pickMediaFiles(files = [], enlargement = null) {
  const out = { video: null, thumb: null, poster: null, standard: null, large: null, enlargement: null };
  for (const f of Array.isArray(files) ? files : []) {
    const entry = fileEntry(f);
    if (!entry) continue;
    const name = String(f.name ?? '').toLowerCase();
    if (name === 'standard') {
      if (isVideoMime(entry.mimetype)) out.video ??= entry;
      else out.standard ??= entry;
    } else if (name === '160x160' || name === 'thumbnail' || name === 'thumb') {
      out.thumb ??= entry;
    } else if (name === 'poster') {
      out.poster ??= entry;
    } else if (name === '1920x' || name === '1280x') {
      if (isVideoMime(entry.mimetype)) out.video ??= entry;
      else if (!out.large || (entry.width ?? 0) > (out.large.width ?? 0)) out.large = entry;
    } else if (name === '960x') {
      out.enlargement ??= entry;
    } else if (isVideoMime(entry.mimetype)) {
      out.video ??= entry;
    } else {
      out.poster ??= entry;
    }
  }
  if (enlargement?.url && !out.video) {
    const enl = fileEntry({ name: enlargement.name || '960x', ...enlargement });
    if (enl && !isVideoMime(enl.mimetype)) out.enlargement ??= enl;
  }
  return out;
}

/**
 * 从 Caveduck 公开卡 JSON 抽完整媒体清单（URL 仍为远程，下载由 service 层做）。
 * @returns {{version:number, cover:object, expressions:Array, inline:Array, prologues:Array,
 *           tags:object|null, defaultExpression:number, candidShotExpression:number}}
 */
export function extractCaveduckMedia(raw = {}) {
  const details = raw?.details && typeof raw.details === 'object' ? raw.details : {};
  const translated = raw?.details_translated && typeof raw.details_translated === 'object' ? raw.details_translated : {};

  const coverFiles = Array.isArray(raw?.image_media?.files) ? raw.image_media.files : [];
  const picked = pickMediaFiles(coverFiles, raw?.image_media?.enlargement ?? null);
  const cover = {
    static: raw?.image ? fileEntry({ url: raw.image }) : null,
    video: picked.video,
    thumb: picked.thumb,
    poster: picked.poster,
    ...(picked.standard ? { standard: picked.standard } : {}),
    ...(picked.large ? { large: picked.large } : {}),
    ...(picked.enlargement ? { enlargement: picked.enlargement } : {}),
  };

  const rawExprs = Array.isArray(details.expressions) ? details.expressions : [];
  const expressions = rawExprs.map((e, i) => {
    const files = Array.isArray(e?.media?.files) ? e.media.files : [];
    const pickedE = pickMediaFiles(files, e?.media?.enlargement ?? null);
    return {
      key: expressionKey(e?.imageName, i),
      label: String(e?.imageName ?? ''),
      internal: String(e?.imageNameInternal ?? ''),
      nsfw: !!(e?.isNSFW || e?.isPorn),
      restricted: !!e?.isRestricted || e?.isRevealed === false,
      static: e?.imagePath ? fileEntry({ url: e.imagePath }) : null,
      video: pickedE.video,
      thumb: pickedE.thumb,
      poster: pickedE.poster,
      ...(pickedE.standard ? { standard: pickedE.standard } : {}),
      ...(pickedE.large ? { large: pickedE.large } : {}),
      ...(pickedE.enlargement ? { enlargement: pickedE.enlargement } : {}),
    };
  });

  // 正文/开场白的 HTML 内嵌图：原版、译文、每个 prologue 都扫一遍
  const htmlSources = [];
  for (const box of [details, ...Object.values(translated)]) {
    if (!box || typeof box !== 'object') continue;
    htmlSources.push(box.user_desc, box.desc, box.long_desc, box.creator_comment);
  }
  const rawPrologues = Array.isArray(raw?.prologues) ? raw.prologues : [];
  for (const p of rawPrologues) {
    htmlSources.push(p?.details?.first_chat_content, p?.details?.structured_content);
  }
  const inline = [];
  for (const h of htmlSources) {
    for (const url of extractHtmlImageUrls(h)) if (!inline.some((x) => x.url === url)) inline.push({ url });
  }

  const prologues = rawPrologues
    .map((p, i) => {
      const titleUrl = String(p?.title_image_url ?? '').trim();
      if (!titleUrl) return null;
      return { index: i, uuid: p?.uuid ?? null, titleImage: fileEntry({ url: titleUrl }) };
    })
    .filter(Boolean);

  const tagging = details.imageTagging && typeof details.imageTagging === 'object' ? details.imageTagging : null;
  const tags = tagging
    ? {
      x: Array.isArray(tagging.x) ? tagging.x.map((t) => ({ id: String(t?.id ?? ''), label: String(t?.label ?? '') })).filter((t) => t.label) : [],
      y: Array.isArray(tagging.y) ? tagging.y.map((t) => ({ id: String(t?.id ?? ''), label: String(t?.label ?? '') })).filter((t) => t.label) : [],
    }
    : null;

  return {
    version: 1,
    cover,
    expressions,
    inline,
    prologues,
    tags,
    defaultExpression: Number.isFinite(Number(details.default_expression)) ? Number(details.default_expression) : 0,
    candidShotExpression: Number.isFinite(Number(details.candid_shot_expression)) ? Number(details.candid_shot_expression) : 0,
  };
}

/** 归一化原站相册接口（/api/album/character/<uuid> 等）返回的条目。 */
export function normalizeCaveduckAlbum(payload = {}) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.items) ? payload.items
      : Array.isArray(payload?.expressions) ? payload.expressions
        : [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it || typeof it !== 'object') continue;
    const files = Array.isArray(it?.media?.files) ? it.media.files : [];
    const picked = pickMediaFiles(files, it?.media?.enlargement ?? null);
    const fallbackUrl = it.url ? normalizeCaveduckMediaUrl(it.url) : '';
    const staticEntry = picked.large ?? picked.standard ?? (fallbackUrl ? fileEntry({ url: fallbackUrl }) : null);
    const dedupeKey = it.mediaId ? `media:${it.mediaId}` : (staticEntry?.url || picked.poster?.url || picked.video?.url || '');
    if (!dedupeKey || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      index: out.length,
      mediaId: it.mediaId ? String(it.mediaId) : (it.id ? String(it.id) : ''),
      type: String(it.type ?? (it.isSnapshot ? 'snapshot' : 'expression')),
      label: String(it.name ?? it.imageName ?? it.title ?? ''),
      watched: it.watched !== false,
      isRepresentative: !!it.isRepresentative,
      restricted: !!(it.isRestricted || it.is_restricted),
      nsfw: !!(it.isNSFW || it.isPorn),
      cost: Number.isFinite(Number(it.cost)) ? Number(it.cost) : 0,
      static: staticEntry,
      poster: picked.poster,
      thumb: picked.thumb,
      video: picked.video,
      ...(picked.standard ? { standard: picked.standard } : {}),
      ...(picked.large ? { large: picked.large } : {}),
      ...(picked.enlargement ? { enlargement: picked.enlargement } : {}),
    });
  }
  return out;
}

/** 本地文件名（不含扩展名）。index 保证重名表情也能各自落地。 */
export function mediaLocalName(item = {}) {
  if (item.slot === 'cover') return `cover-${item.kind}`;
  if (item.slot === 'expression') return `expr-${Number(item.index ?? 0) + 1}-${item.key ?? 'expr'}-${item.kind}`;
  if (item.slot === 'inline') return `inline-${Number(item.index ?? 0) + 1}`;
  if (item.slot === 'prologue') return `prologue-${Number(item.index ?? 0) + 1}-title`;
  if (item.slot === 'album') return `album-${Number(item.index ?? 0) + 1}-${item.kind || 'image'}`;
  return 'asset';
}

/**
 * 待下载清单。
 * @param {object} media extractCaveduckMedia 的产物
 * @param {{includeVideo?:boolean, maxExpressions?:number, maxInline?:number, maxAlbum?:number, includeEnlargement?:boolean}} opts
 */
export function mediaDownloadPlan(media, {
  includeVideo = true,
  maxExpressions = 40,
  maxInline = 20,
  maxAlbum = 60,
  includeEnlargement = true,
} = {}) {
  const plan = [];
  const plannedUrls = new Set();
  const add = (slot, kind, entry, extra = {}, { dedupe = false } = {}) => {
    if (!entry?.url) return;
    if (dedupe && plannedUrls.has(entry.url)) return;
    plannedUrls.add(entry.url);
    plan.push({
      slot, kind,
      url: entry.url,
      mimetype: entry.mimetype ?? '',
      ext: entry.ext || extFromMime(entry.mimetype, entry.url),
      ...extra,
    });
  };

  const c = media?.cover ?? {};
  add('cover', 'static', c.static);
  add('cover', 'poster', c.poster);
  add('cover', 'thumb', c.thumb);
  if (includeVideo) add('cover', 'video', c.video);
  if (includeEnlargement) {
    add('cover', 'large', c.large, {}, { dedupe: true });
    add('cover', 'enlargement', c.enlargement, {}, { dedupe: true });
  }

  for (const [i, e] of (media?.expressions ?? []).slice(0, maxExpressions).entries()) {
    add('expression', 'static', e.static, { key: e.key, index: i });
    add('expression', 'poster', e.poster, { key: e.key, index: i });
    if (includeVideo) add('expression', 'video', e.video, { key: e.key, index: i });
    if (includeEnlargement) {
      add('expression', 'large', e.large, { key: e.key, index: i }, { dedupe: true });
      add('expression', 'enlargement', e.enlargement, { key: e.key, index: i }, { dedupe: true });
    }
  }

  for (const [i, it] of (media?.inline ?? []).slice(0, maxInline).entries()) {
    add('inline', 'image', { url: it.url, mimetype: '' }, { index: i });
  }

  for (const p of media?.prologues ?? []) add('prologue', 'title', p.titleImage, { index: p.index, uuid: p.uuid });

  for (const [i, a] of (media?.album ?? []).slice(0, maxAlbum).entries()) {
    if (a?.restricted || a?.watched === false) continue;
    add('album', 'static', a.static, { index: i }, { dedupe: true });
    add('album', 'poster', a.poster, { index: i }, { dedupe: true });
    if (includeEnlargement) add('album', 'enlargement', a.enlargement, { index: i }, { dedupe: true });
    if (includeVideo) add('album', 'video', a.video, { index: i }, { dedupe: true });
  }
  return plan;
}

/**
 * 把下载结果写回媒体清单：远程 url 旁同时保留 localUrl，卡里渲染优先用本地。
 * @param {object} media 原始清单
 * @param {Array<{slot:string,kind:string,key?:string,index?:number,url:string,localUrl:string,ext:string,mimetype:string}>} downloaded
 */
export function applyMediaDownloads(media, downloaded = []) {
  const clone = structuredClone(media ?? {});
  clone.cover = clone.cover ?? {};
  clone.expressions = Array.isArray(clone.expressions) ? clone.expressions : [];
  clone.inline = Array.isArray(clone.inline) ? clone.inline : [];
  clone.prologues = Array.isArray(clone.prologues) ? clone.prologues : [];

  const attach = (target, kind, d) => {
    if (!target || !kind) return;
    const prev = target[kind] && typeof target[kind] === 'object' ? target[kind] : {};
    target[kind] = { ...prev, url: d.localUrl, localUrl: d.localUrl, ext: d.ext, mimetype: d.mimetype || prev.mimetype || '' };
  };

  for (const d of downloaded) {
    if (d.slot === 'cover') attach(clone.cover, d.kind, d);
    else if (d.slot === 'expression') {
      const e = clone.expressions[d.index];
      if (e) attach(e, d.kind, d);
    } else if (d.slot === 'inline') {
      const it = clone.inline[d.index];
      if (it) it.localUrl = d.localUrl;
    } else if (d.slot === 'prologue') {
      const p = clone.prologues.find((x) => x.index === d.index);
      if (p) p.titleImage = { ...(p.titleImage ?? {}), url: d.localUrl, localUrl: d.localUrl, ext: d.ext, mimetype: d.mimetype };
    } else if (d.slot === 'album' && Array.isArray(clone.album)) {
      const a = clone.album[d.index];
      if (a) attach(a, d.kind, d);
    }
  }

  // 聊天立绘只认一组 key→url：高清 > 海报 > 静态 > 视频
  const expressions = {};
  for (const e of clone.expressions) {
    const uri = e?.enlargement?.localUrl || e?.large?.localUrl || e?.poster?.localUrl || e?.static?.localUrl || e?.video?.localUrl
      || e?.enlargement?.url || e?.large?.url || e?.poster?.url || e?.static?.url || '';
    if (e?.key && uri) expressions[e.key] = uri;
  }

  const inlineMap = {};
  for (const it of clone.inline) if (it.url && it.localUrl) inlineMap[it.url] = it.localUrl;

  return { media: clone, expressions, inlineMap };
}
