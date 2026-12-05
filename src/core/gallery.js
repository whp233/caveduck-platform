// 角色画廊与原生轮播模型（纯函数）：
// 把封面多形态、原站相册（album）、表情差分、场景媒体、开场白插图与正文内嵌图合并去重，
// 供详情页 Hero 轮播、缩略图条、全量相册网格与大图灯箱统一消费。
import { extractExpressionMap, extractSceneMediaList } from './expressions.js';
import { isVideoMime, normalizeCaveduckMediaUrl } from './mediaAssets.js';

const VIDEO_EXT_RE = /\.(mp4|webm|mov)(?:[?#].*)?$/i;

export function canonicalMediaUrl(url = '') {
  const s = String(url ?? '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return normalizeCaveduckMediaUrl(s);
  return s;
}

export function isVideoAsset(url = '', mimetype = '') {
  if (isVideoMime(mimetype)) return true;
  return VIDEO_EXT_RE.test(String(url ?? ''));
}

export function wrapIndex(index = 0, len = 0, delta = 0) {
  if (!Number.isFinite(len) || len <= 0) return -1;
  const cur = Number.isFinite(index) ? Math.trunc(index) : 0;
  return ((cur + delta) % len + len) % len;
}

/** 计算需要后台预加载的邻近索引（仅当 >1 项时返回左右各一且去重）。 */
export function adjacentIndices(index = 0, len = 0) {
  if (!Number.isFinite(len) || len <= 1) return [];
  const prev = wrapIndex(index, len, -1);
  const next = wrapIndex(index, len, 1);
  const out = [];
  if (prev >= 0 && prev !== index) out.push(prev);
  if (next >= 0 && next !== index && next !== prev) out.push(next);
  return out;
}

function pickUrl(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return canonicalMediaUrl(entry);
  return canonicalMediaUrl(entry.localUrl || entry.url || '');
}

function pickRemoteUrl(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return canonicalMediaUrl(entry.url || '');
}

function buildSrcsetFromEntries(entries = []) {
  const seen = new Set();
  const candidates = [];
  for (const e of entries) {
    if (!e) continue;
    const url = pickUrl(e);
    if (!url || isVideoAsset(url, e.mimetype) || seen.has(url)) continue;
    seen.add(url);
    const w = Number(e.width) > 0 ? Number(e.width) : 0;
    candidates.push({ url, width: w });
  }
  const withWidths = candidates.filter((c) => c.width > 0);
  if (withWidths.length < 2) return '';
  return withWidths
    .sort((a, b) => a.width - b.width)
    .map((c) => `${c.url} ${c.width}w`)
    .join(', ');
}

function normalizeEntryUrls(obj = {}) {
  const urls = new Set();
  for (const k of ['enlargement', 'large', 'poster', 'standard', 'static', 'thumb', 'video']) {
    const u = pickUrl(obj[k]);
    if (u) urls.add(u);
    const ru = pickRemoteUrl(obj[k]);
    if (ru) urls.add(ru);
  }
  return [...urls];
}

/**
 * 构建角色详情统一画廊清单。
 * 优先级：封面 -> 相册(album) -> 表情差分 -> 场景媒体(sceneMedia) -> 开场白插图 -> 正文内嵌图。
 */
export function buildCardGallery(card = {}, { avatarUrl = '', includeLocked = true } = {}) {
  const data = card?.data && typeof card.data === 'object' ? card.data : card;
  const cd = data?.extensions?.caveduck && typeof data.extensions.caveduck === 'object'
    ? data.extensions.caveduck
    : {};
  const media = cd?.media && typeof cd.media === 'object' ? cd.media : {};

  const items = [];
  const urlToIndex = new Map();
  const mediaIdToIndex = new Map();

  const registerUrls = (idx, urls = [], mediaId = '') => {
    if (mediaId) mediaIdToIndex.set(mediaId, idx);
    for (const u of urls) {
      if (u && !urlToIndex.has(u)) urlToIndex.set(u, idx);
    }
  };

  const findExisting = (urls = [], mediaId = '') => {
    if (mediaId && mediaIdToIndex.has(mediaId)) return mediaIdToIndex.get(mediaId);
    for (const u of urls) {
      if (u && urlToIndex.has(u)) return urlToIndex.get(u);
    }
    return -1;
  };

  const upsertItem = (rawItem, urls = []) => {
    const primary = rawItem.videoUrl || rawItem.fullUrl || rawItem.posterUrl || rawItem.thumbUrl;
    if (!primary) return;

    const existingIdx = findExisting(urls, rawItem.mediaId);
    if (existingIdx >= 0) {
      const cur = items[existingIdx];
      items[existingIdx] = {
        ...cur,
        mediaId: cur.mediaId || rawItem.mediaId || '',
        caption: cur.caption || rawItem.caption || '',
        key: cur.key || rawItem.key || '',
        nsfw: cur.nsfw || !!rawItem.nsfw,
        restricted: !!(cur.restricted || rawItem.restricted),
        watched: cur.watched || rawItem.watched !== false,
        locked: !!(cur.locked || rawItem.locked),
        videoUrl: cur.videoUrl || rawItem.videoUrl || '',
        posterUrl: cur.posterUrl || rawItem.posterUrl || '',
        fullUrl: cur.fullUrl || rawItem.fullUrl || '',
        thumbUrl: cur.thumbUrl || rawItem.thumbUrl || '',
        largeUrl: cur.largeUrl || rawItem.largeUrl || '',
        srcset: cur.srcset || rawItem.srcset || '',
        cost: cur.cost || rawItem.cost || 0,
        isRepresentative: cur.isRepresentative || !!rawItem.isRepresentative,
      };
      registerUrls(existingIdx, urls, rawItem.mediaId);
      return;
    }

    const idx = items.length;
    items.push({ index: idx, ...rawItem });
    registerUrls(idx, urls, rawItem.mediaId);
  };

  // 1) 主封面（Cover）
  const cov = media?.cover ?? {};
  const coverVideo = pickUrl(cov.video);
  const coverPoster = pickUrl(cov.poster);
  const coverLarge = pickUrl(cov.enlargement) || pickUrl(cov.large);
  const coverStatic = pickUrl(cov.standard) || pickUrl(cov.static) || canonicalMediaUrl(avatarUrl);
  const coverThumb = pickUrl(cov.thumb) || coverPoster || coverStatic || coverLarge;
  const coverFull = coverLarge || coverPoster || coverStatic;
  if (coverVideo || coverFull || coverThumb) {
    upsertItem({
      id: 'cover-0',
      kind: 'cover',
      caption: '角色封面',
      nsfw: false,
      restricted: false,
      watched: true,
      locked: false,
      isRepresentative: true,
      mediaId: '',
      key: '',
      videoUrl: coverVideo,
      posterUrl: coverPoster || coverStatic || coverThumb,
      fullUrl: coverFull || coverThumb,
      largeUrl: coverLarge || coverFull || coverThumb,
      thumbUrl: coverThumb || coverFull,
      srcset: buildSrcsetFromEntries([cov.thumb, cov.standard, cov.poster, cov.enlargement, cov.large, cov.static]),
      cost: 0,
    }, [...normalizeEntryUrls(cov), canonicalMediaUrl(avatarUrl)].filter(Boolean));
  }

  // 2) 原站相册列表（Album API，若有）
  for (const [i, a] of (Array.isArray(media.album) ? media.album : []).entries()) {
    const vid = pickUrl(a.video);
    const poster = pickUrl(a.poster);
    const large = pickUrl(a.enlargement) || pickUrl(a.large);
    const stat = pickUrl(a.standard) || pickUrl(a.static);
    const full = large || stat || poster;
    const thumb = pickUrl(a.thumb) || poster || stat || large;
    const watched = a.watched !== false;
    upsertItem({
      id: a.mediaId ? `album-${a.mediaId}` : `album-${i}`,
      kind: a.type === 'snapshot' ? 'snapshot' : 'album',
      caption: a.label || (a.type === 'snapshot' ? `快照 #${i + 1}` : `相册 #${i + 1}`),
      nsfw: !!a.nsfw,
      restricted: !!a.restricted,
      watched,
      locked: !watched || !!a.restricted,
      isRepresentative: !!a.isRepresentative,
      mediaId: a.mediaId || '',
      key: '',
      videoUrl: vid,
      posterUrl: poster || stat || thumb,
      fullUrl: full || thumb,
      largeUrl: large || full || thumb,
      thumbUrl: thumb || full,
      srcset: buildSrcsetFromEntries([a.thumb, a.standard, a.poster, a.enlargement, a.large, a.static]),
      cost: Number(a.cost) || 0,
    }, normalizeEntryUrls(a));
  }

  // 3) Caveduck 表情差分列表
  for (const [i, e] of (Array.isArray(media.expressions) ? media.expressions : []).entries()) {
    const vid = pickUrl(e.video);
    const poster = pickUrl(e.poster);
    const large = pickUrl(e.enlargement) || pickUrl(e.large);
    const stat = pickUrl(e.standard) || pickUrl(e.static);
    const full = large || poster || stat;
    const thumb = pickUrl(e.thumb) || poster || stat || large;
    const restricted = !!e.restricted;
    upsertItem({
      id: `expr-${i}`,
      kind: 'expression',
      caption: e.label || e.key || `表情 #${i + 1}`,
      nsfw: !!e.nsfw,
      restricted,
      watched: !restricted,
      locked: restricted,
      isRepresentative: i === Number(media.defaultExpression ?? -1),
      mediaId: '',
      key: e.key || '',
      videoUrl: vid,
      posterUrl: poster || stat || thumb,
      fullUrl: full || thumb,
      largeUrl: large || full || thumb,
      thumbUrl: thumb || full,
      srcset: buildSrcsetFromEntries([e.thumb, e.standard, e.poster, e.enlargement, e.large, e.static]),
      cost: 0,
    }, normalizeEntryUrls(e));
  }

  // 4) 通用情绪立绘表（含 CHARX / 本地手动上传表情）
  const exprMap = extractExpressionMap(card);
  for (const [key, url] of Object.entries(exprMap)) {
    const canon = canonicalMediaUrl(url);
    if (!canon) continue;
    const video = isVideoAsset(canon);
    upsertItem({
      id: `exprmap-${key}`,
      kind: 'expression',
      caption: key,
      nsfw: false,
      restricted: false,
      watched: true,
      locked: false,
      isRepresentative: false,
      mediaId: '',
      key,
      videoUrl: video ? canon : '',
      posterUrl: video ? '' : canon,
      fullUrl: video ? '' : canon,
      largeUrl: video ? '' : canon,
      thumbUrl: canon,
      srcset: '',
      cost: 0,
    }, [canon]);
  }

  // 5) 场景图列表（sceneMedia）
  for (const [i, s] of extractSceneMediaList(card).entries()) {
    const canon = canonicalMediaUrl(s.url);
    if (!canon) continue;
    const video = isVideoAsset(canon);
    upsertItem({
      id: `scene-${i}`,
      kind: 'scene',
      caption: s.tag || `场景 #${i + 1}`,
      nsfw: false,
      restricted: false,
      watched: true,
      locked: false,
      isRepresentative: false,
      mediaId: '',
      key: s.tag || '',
      videoUrl: video ? canon : '',
      posterUrl: video ? '' : canon,
      fullUrl: video ? '' : canon,
      largeUrl: video ? '' : canon,
      thumbUrl: canon,
      srcset: '',
      cost: 0,
    }, [canon]);
  }

  // 6) 开场白标题图
  for (const [i, p] of (Array.isArray(media.prologues) ? media.prologues : []).entries()) {
    const img = p?.titleImage;
    const canon = pickUrl(img);
    if (!canon) continue;
    upsertItem({
      id: `prologue-${i}`,
      kind: 'prologue',
      caption: `开场插图 #${i + 1}`,
      nsfw: false,
      restricted: false,
      watched: true,
      locked: false,
      isRepresentative: false,
      mediaId: '',
      key: '',
      videoUrl: isVideoAsset(canon, img?.mimetype) ? canon : '',
      posterUrl: canon,
      fullUrl: canon,
      largeUrl: canon,
      thumbUrl: canon,
      srcset: '',
      cost: 0,
    }, [canon, pickRemoteUrl(img)].filter(Boolean));
  }

  // 7) 正文内嵌图
  for (const [i, it] of (Array.isArray(media.inline) ? media.inline : []).entries()) {
    const local = canonicalMediaUrl(it?.localUrl || '');
    const remote = canonicalMediaUrl(it?.url || '');
    const src = local || remote;
    if (!src) continue;
    upsertItem({
      id: `inline-${i}`,
      kind: 'inline',
      caption: `设定插图 #${i + 1}`,
      nsfw: false,
      restricted: false,
      watched: true,
      locked: false,
      isRepresentative: false,
      mediaId: '',
      key: '',
      videoUrl: isVideoAsset(src) ? src : '',
      posterUrl: src,
      fullUrl: src,
      largeUrl: src,
      thumbUrl: src,
      srcset: '',
      cost: 0,
    }, [local, remote].filter(Boolean));
  }

  const list = includeLocked ? items : items.filter((it) => !it.locked && !it.restricted);
  return list.map((item, idx) => ({ ...item, index: idx }));
}

export function pickGalleryDisplay(item = {}, { preferLarge = false, preferVideo = true } = {}) {
  const locked = !!item.locked || !!item.restricted;
  if (preferVideo && item.videoUrl && !locked) {
    return {
      type: 'video',
      src: item.videoUrl,
      poster: item.posterUrl || item.thumbUrl || item.fullUrl || '',
      srcset: '',
      thumb: item.thumbUrl || item.posterUrl || item.fullUrl || '',
      locked,
    };
  }
  const src = preferLarge
    ? (item.largeUrl || item.fullUrl || item.posterUrl || item.thumbUrl || '')
    : (item.fullUrl || item.posterUrl || item.thumbUrl || item.largeUrl || '');
  return {
    type: 'image',
    src,
    poster: '',
    srcset: item.srcset || '',
    thumb: item.thumbUrl || src,
    locked,
  };
}

export function buildGalleryStats(items = []) {
  const list = Array.isArray(items) ? items : [];
  let unlocked = 0;
  let locked = 0;
  let restricted = 0;
  let videos = 0;
  let expressions = 0;
  for (const it of list) {
    if (it.restricted) restricted++;
    if (it.locked || it.restricted) locked++;
    else unlocked++;
    if (it.videoUrl) videos++;
    if (it.kind === 'expression') expressions++;
  }
  return { total: list.length, unlocked, locked, restricted, videos, expressions };
}
