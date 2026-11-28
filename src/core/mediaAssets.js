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

const IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi;

/** HTML 里所有 http(s) 图片地址（img src + CSS url()），去重保序。 */
export function extractHtmlImageUrls(html = '') {
  const src = String(html ?? '');
  const out = [];
  const push = (raw) => {
    const u = String(raw ?? '').trim();
    if (!/^https?:\/\//i.test(u)) return;
    if (!out.includes(u)) out.push(u);
  };
  for (const m of src.matchAll(IMG_SRC_RE)) push(m[1] ?? m[2] ?? m[3]);
  for (const m of src.matchAll(CSS_URL_RE)) push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 把 HTML 里的远程图片地址替换成本地路径（用于卡内正文的离线渲染）。 */
export function rewriteHtmlImageUrls(html = '', map = {}) {
  let out = String(html ?? '');
  for (const [from, to] of Object.entries(map ?? {})) {
    if (!from || !to || from === to) continue;
    // 只匹配完整 URL，避免 http://x/a.png 误伤 http://x/a.png2
    out = out.replace(new RegExp(`${escapeRe(from)}(?![\\w.\\-])`, 'g'), to);
  }
  return out;
}

function fileEntry(f, mimeFallback = '') {
  if (!f?.url) return null;
  const mimetype = String(f.mimetype ?? mimeFallback ?? '');
  const entry = { url: String(f.url), mimetype, ext: extFromMime(mimetype, f.url) };
  if (Number.isFinite(Number(f.width)) && Number(f.width) > 0) entry.width = Number(f.width);
  if (Number.isFinite(Number(f.height)) && Number(f.height) > 0) entry.height = Number(f.height);
  if (Number.isFinite(Number(f.duration)) && Number(f.duration) > 0) entry.duration = Number(f.duration);
  return entry;
}

/**
 * 从 media.files[] 里按用途挑文件。
 * standard=正片、160x160=缩略、poster=静态海报；未知名字按 mime 兜底。
 */
export function pickMediaFiles(files = []) {
  const out = { video: null, thumb: null, poster: null };
  for (const f of Array.isArray(files) ? files : []) {
    const entry = fileEntry(f);
    if (!entry) continue;
    const name = String(f.name ?? '').toLowerCase();
    if (name === 'standard') out.video ??= entry;
    else if (name === '160x160' || name === 'thumbnail' || name === 'thumb') out.thumb ??= entry;
    else if (name === 'poster') out.poster ??= entry;
    else if (isVideoMime(entry.mimetype)) out.video ??= entry;
    else out.poster ??= entry;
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
  const picked = pickMediaFiles(coverFiles);
  const cover = {
    static: raw?.image ? fileEntry({ url: raw.image }) : null,
    video: picked.video,
    thumb: picked.thumb,
    poster: picked.poster,
  };

  const rawExprs = Array.isArray(details.expressions) ? details.expressions : [];
  const expressions = rawExprs.map((e, i) => {
    const files = Array.isArray(e?.media?.files) ? e.media.files : [];
    const pickedE = pickMediaFiles(files);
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

/** 本地文件名（不含扩展名）。index 保证重名表情也能各自落地。 */
export function mediaLocalName(item = {}) {
  if (item.slot === 'cover') return `cover-${item.kind}`;
  if (item.slot === 'expression') return `expr-${Number(item.index ?? 0) + 1}-${item.key ?? 'expr'}-${item.kind}`;
  if (item.slot === 'inline') return `inline-${Number(item.index ?? 0) + 1}`;
  if (item.slot === 'prologue') return `prologue-${Number(item.index ?? 0) + 1}-title`;
  return 'asset';
}

/**
 * 待下载清单。
 * @param {object} media extractCaveduckMedia 的产物
 * @param {{includeVideo?:boolean, maxExpressions?:number, maxInline?:number}} opts
 */
export function mediaDownloadPlan(media, { includeVideo = true, maxExpressions = 40, maxInline = 20 } = {}) {
  const plan = [];
  const add = (slot, kind, entry, extra = {}) => {
    if (!entry?.url) return;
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

  for (const [i, e] of (media?.expressions ?? []).slice(0, maxExpressions).entries()) {
    add('expression', 'static', e.static, { key: e.key, index: i });
    add('expression', 'poster', e.poster, { key: e.key, index: i });
    if (includeVideo) add('expression', 'video', e.video, { key: e.key, index: i });
  }

  for (const [i, it] of (media?.inline ?? []).slice(0, maxInline).entries()) {
    add('inline', 'image', { url: it.url, mimetype: '' }, { index: i });
  }

  for (const p of media?.prologues ?? []) add('prologue', 'title', p.titleImage, { index: p.index, uuid: p.uuid });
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
    }
  }

  // 聊天立绘只认一组 key→url：海报 > 静态 > 视频
  const expressions = {};
  for (const e of clone.expressions) {
    const uri = e?.poster?.localUrl || e?.static?.localUrl || e?.video?.localUrl
      || e?.poster?.url || e?.static?.url || '';
    if (e?.key && uri) expressions[e.key] = uri;
  }

  const inlineMap = {};
  for (const it of clone.inline) if (it.url && it.localUrl) inlineMap[it.url] = it.localUrl;

  return { media: clone, expressions, inlineMap };
}
