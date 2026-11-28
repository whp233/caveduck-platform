// 卡的导入导出编排：字节流 → {卡, 头像} / 卡 → 字节流。
//
// 三种容器：
//   PNG   角色卡嵌在文本块里（V3 = ccv3，V2 = chara）
//   CHARX zip 包（card.json + assets/）
//   JSON  裸卡（v1/v2/v3 均可，导入时归一化）
// 这里不碰数据库、不碰文件系统 —— 纯字节进、纯字节出，方便测试与后续换存储。
import path from 'node:path';
import {
  isPng, extractCard, embedCard, stripCardChunks, blankPng, readPng,
} from './png.js';
import { isZip, unpackCharx, packCharx } from './charx.js';
import {
  normalizeCard, validateCard, toV2, cardName, blankCard, V2_LOSSY_FIELDS,
} from './card.js';

export const FORMATS = /** @type {const} */ (['png', 'charx', 'json']);
export const MIME = {
  png: 'image/png',
  charx: 'application/zip',
  json: 'application/json; charset=utf-8',
};

export class CardImportError extends Error {
  constructor(message, { issues = [], warnings = [], format = null } = {}) {
    super(message);
    this.name = 'CardImportError';
    this.issues = issues;
    this.warnings = warnings;
    this.format = format;
  }
}

/** 认格式：优先看魔数，再看扩展名。认不出就抛，不猜。 */
export function detectFormat(buf, filename = '') {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw new CardImportError('文件是空的');
  if (isPng(buf)) return 'png';
  if (isZip(buf)) return 'charx';
  const text = buf.subarray(0, Math.min(buf.length, 8192)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (text.startsWith('{') || text.startsWith('[')) return 'json';
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.png' || ext === '.charx' || ext === '.json') {
    throw new CardImportError(`扩展名是 ${ext}，但内容不是（文件可能损坏或是占位符）`);
  }
  throw new CardImportError('认不出格式：不是 PNG / CHARX(zip) / JSON');
}

/**
 * 导入。
 * @returns {{ format:string, card:object, avatar:{data:Buffer,ext:string,mime:string}|null,
 *             warnings:string[], issues:string[], sourceSpec:string }}
 */
export function importBuffer(buf, { filename = '', defaultName = '未命名' } = {}) {
  const format = detectFormat(buf, filename);
  let raw;
  let avatar = null;
  let extra = {};

  if (format === 'png') {
    let info = null;
    try {
      info = readPng(buf);
    } catch (err) {
      throw new CardImportError(`PNG 读不了：${err.message}`, { format });
    }
    const found = extractCard(buf);
    if (!found || !found.card) {
      const why = found?.errors?.length
        ? `卡块解析失败：${found.errors.join('；')}`
        : '没有 chara / ccv3 文本块';
      throw new CardImportError(`这张 PNG 里没有可读的角色卡（${why}）`, { format });
    }
    raw = found.card;
    extra = { chunk: found.key, width: info.width, height: info.height };
    // 头像存的是去掉卡块的图：卡在库里是结构化数据，不需要在图片里再存一份
    const stripped = stripCardChunks(buf);
    // 1×1 透明占位图不当头像 —— 列表里会变成一块空白，比显示首字还难看
    const tiny = info.width * info.height <= 4;
    avatar = stripped.length > 8 && !tiny ? { data: stripped, ext: 'png', mime: MIME.png } : null;
  } else if (format === 'charx') {
    let pack;
    try {
      pack = unpackCharx(buf);
    } catch (err) {
      throw new CardImportError(`CHARX 解析失败：${err.message}`, { format });
    }
    raw = pack.card;
    extra = { entries: pack.assetList.length + 1 };
    if (pack.avatar) {
      const ext = (path.extname(pack.avatar.name).slice(1) || 'png').toLowerCase();
      const mime = `image/${ext === 'jpg' ? 'jpeg' : ext}`;
      let tiny = false;
      if (ext === 'png' && isPng(pack.avatar.data)) {
        try {
          const info = readPng(pack.avatar.data);
          tiny = info.width * info.height <= 4;
        } catch { tiny = false; }
      }
      if (!tiny) avatar = { data: pack.avatar.data, ext: ext === 'jpg' ? 'jpeg' : ext, mime };
    }
  } else {
    let parsed;
    try {
      parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new CardImportError(`JSON 解析失败：${err.message}`, { format });
    }
    if (Array.isArray(parsed)) {
      if (parsed.length !== 1) throw new CardImportError(`JSON 里是 ${parsed.length} 张卡，一次只能导入一张`, { format });
      [raw] = parsed;
    } else {
      raw = parsed?.card ?? parsed?.character ?? parsed;
    }
  }

  let normalized;
  try {
    normalized = normalizeCard(raw, { defaultName });
  } catch (err) {
    throw new CardImportError(`卡结构不对：${err.message}`, { format });
  }
  const { card, spec, warnings } = normalized;
  const check = validateCard(card);
  if (!check.ok) {
    throw new CardImportError(`卡校验没通过：${check.errors.join('；')}`, {
      format, issues: check.errors, warnings: [...warnings, ...check.warnings],
    });
  }

  return {
    format,
    card,
    avatar,
    sourceSpec: spec,
    warnings: [...warnings, ...check.warnings],
    issues: [],
    extra,
  };
}

/** 文件名用卡名，去掉 windows / posix 都不接受的字符。 */
export function filenameFor(card, ext) {
  const base = cardName(card, 'character')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80) || 'character';
  return `${base}.${ext}`;
}

/**
 * 导出。
 * @param {object} card
 * @param {{format?:'png'|'charx'|'json', avatar?:Buffer|null, spec?:'v3'|'v2',
 *          extraAssets?:Array<{name:string,data:Buffer,ext?:string,emotion?:string}>}} opts
 * @returns {{ data:Buffer, mime:string, ext:string, filename:string, dropped:string[] }}
 */
export function exportBuffer(card, { format = 'png', avatar = null, spec = 'v3', extraAssets = [] } = {}) {
  if (!FORMATS.includes(format)) throw new Error(`导出格式只能是 ${FORMATS.join(' / ')}`);
  const v3 = normalizeCard(card).card;
  const dropped = [];

  if (format === 'json') {
    const out = spec === 'v2' ? toV2(v3) : v3;
    if (spec === 'v2') dropped.push(...V2_LOSSY_FIELDS);
    return {
      data: Buffer.from(JSON.stringify(out, null, 1), 'utf8'),
      mime: MIME.json,
      ext: 'json',
      filename: filenameFor(v3, 'json'),
      dropped,
    };
  }

  if (format === 'png') {
    const base = avatar && isPng(avatar) ? stripCardChunks(avatar) : blankPng();
    // 两个块都写：老读取器只认 chara，新读取器优先 ccv3
    const withV3 = embedCard(base, spec === 'v2' ? toV2(v3) : v3, { key: 'ccv3' });
    const dual = embedCard(withV3, toV2(v3), { key: 'chara' });
    if (spec === 'v2') dropped.push(...V2_LOSSY_FIELDS);
    return { data: dual, mime: MIME.png, ext: 'png', filename: filenameFor(v3, 'png'), dropped };
  }

  // charx：把头像登记成 icon 资源，指向包内路径，读回来才认得出
  const assets = [];
  const cardAssets = Array.isArray(v3.data.assets) ? [...v3.data.assets] : [];
  if (avatar) {
    const ext = 'png';
    assets.push({ name: 'assets/icon/main.png', data: avatar, compress: false });
    if (!cardAssets.some((a) => a?.type === 'icon')) {
      cardAssets.unshift({ type: 'icon', name: 'main', uri: 'embeded://assets/icon/main.png', ext });
    }
  }
  // 表情差分 / 情境图：包内放 assets/expressions/<emotion>.<ext> 或 assets/scenes/<tag>.<ext>，并登记 embeded:// 引用
  for (const item of extraAssets) {
    if (!item?.name || !item?.data) continue;
    const assetType = item.type === 'scene' ? 'scene' : 'emotion';
    const tag = String(item.tag ?? item.emotion ?? path.basename(item.name).replace(/\.[^.]+$/, '')).trim();
    const ext = String(item.ext ?? path.extname(item.name).slice(1) ?? 'png').toLowerCase() || 'png';
    assets.push({ name: item.name, data: Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data), compress: false });
    if (tag && !cardAssets.some((a) => a?.type === assetType && a?.name === tag)) {
      cardAssets.push({
        type: assetType,
        name: tag,
        ...(item.desc ? { desc: String(item.desc) } : {}),
        uri: `embeded://${item.name}`,
        ext,
      });
    }
  }
  const packedCard = { ...v3, data: { ...v3.data, assets: cardAssets } };
  return {
    data: packCharx(packedCard, assets),
    mime: MIME.charx,
    ext: 'charx',
    filename: filenameFor(v3, 'charx'),
    dropped,
  };
}

/** 空卡直接导出成 PNG（新建卡时给个能看的东西）。 */
export function blankCardPng(name = '') {
  return exportBuffer(blankCard(name), { format: 'png' }).data;
}
