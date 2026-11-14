// PNG 读写：只关心「文本块里塞的角色卡」，图像数据原样搬运。
//
// 生态事实（spike/png-card.mjs 实测）：
//   V2 卡的块名是 `chara`，V3 是 `ccv3`；两个块同时存在时优先 ccv3。
//   块体是 `keyword\0` + base64(UTF-8 JSON)，其余 PDG 块一律不动。
//
// 这里不重新编码图像：嵌入卡 = 在 IHDR 之后插一个 tEXt 块，导出 = 去掉卡块。
// 所以头像文件不会因为反复导入导出而掉画质。
import zlib from 'node:zlib';
import { crc32 } from './crc32.js';

export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const CARD_CHUNKS = /** @type {const} */ (['ccv3', 'chara']);

export function isPng(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG);
}

function makeChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * 遍历块。返回 chunks（可能是几百个，调用方按需用）+ IHDR 信息。
 * strict=true 时校验每个块的 CRC，坏一块就抛（默认宽松：坏卡块会被跳过，图片照样能显）。
 */
export function readPng(buf, { strict = false } = {}) {
  if (!isPng(buf)) throw new Error('不是 PNG：文件签名不对');
  const chunks = [];
  const info = {};
  let off = 8;
  let sawIend = false;
  while (off + 8 <= buf.length) {
    const length = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    const end = off + 12 + length;
    if (end > buf.length) {
      throw new Error(`PNG 截断：块 ${type} 声明 ${length} 字节，文件只剩 ${buf.length - off - 12}`);
    }
    const data = buf.subarray(off + 8, off + 8 + length);
    const stored = buf.readUInt32BE(off + 8 + length);
    const actual = crc32(buf.subarray(off + 4, off + 8 + length));
    if (strict && stored !== actual) {
      throw new Error(`PNG 块 ${type} CRC 校验失败（存 ${stored.toString(16)}，算 ${actual.toString(16)}）`);
    }
    chunks.push({ type, length, offset: off, data, crcOk: stored === actual });
    if (type === 'IHDR' && length >= 13) {
      Object.assign(info, {
        width: buf.readUInt32BE(off + 8),
        height: buf.readUInt32BE(off + 12),
        bitDepth: buf[off + 16],
        colorType: buf[off + 17],
        interlace: buf[off + 20],
      });
    }
    off = end;
    if (type === 'IEND') { sawIend = true; break; }
  }
  if (!sawIend) throw new Error('PNG 不完整：找不到 IEND（文件被截断，或根本不是图片）');
  return { ...info, chunks, bytes: buf.length };
}

/** 文本块解码 → { keyword, text }；非文本块返回 null。 */
export function decodeTextChunk(type, data) {
  if (type === 'tEXt') {
    const zero = data.indexOf(0);
    if (zero < 0) return null;
    return { keyword: data.subarray(0, zero).toString('latin1'), text: data.subarray(zero + 1).toString('latin1') };
  }
  if (type === 'zTXt') {
    const zero = data.indexOf(0);
    if (zero < 0 || zero + 2 > data.length) return null;
    return {
      keyword: data.subarray(0, zero).toString('latin1'),
      text: zlib.inflateSync(data.subarray(zero + 2)).toString('latin1'),
    };
  }
  if (type === 'iTXt') {
    const zero = data.indexOf(0);
    if (zero < 0) return null;
    const compressed = data[zero + 1] === 1;
    const rest = data.subarray(zero + 3);           // 跳过 compFlag + compMethod
    const p1 = rest.indexOf(0);                     // languageTag
    const p2 = rest.indexOf(0, p1 + 1);             // translatedKeyword
    if (p1 < 0 || p2 < 0) return null;
    const body = compressed ? zlib.inflateSync(rest.subarray(p2 + 1)) : rest.subarray(p2 + 1);
    return { keyword: data.subarray(0, zero).toString('latin1'), text: body.toString('utf8') };
  }
  return null;
}

function parseCardPayload(keyword, text) {
  const b64 = String(text).replace(/\s+/g, '');
  let json;
  try {
    json = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch (err) {
    throw new Error(`PNG 里的 ${keyword} 块不是合法 JSON：${err.message}`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error(`PNG 里的 ${keyword} 块不是 JSON 对象`);
  }
  return json;
}

/**
 * 取出卡。返回 { key, card } 或 null；块存在但解析失败时把错误放进 errors，
 * 不抛 —— 一张坏卡不应该导致列表页整体炸掉。
 */
export function extractCard(buf, { strict = false } = {}) {
  const found = {};
  const errors = [];
  const { chunks } = readPng(buf, { strict });
  for (const ch of chunks) {
    const decoded = decodeTextChunk(ch.type, ch.data);
    if (!decoded || !CARD_CHUNKS.includes(decoded.keyword)) continue;
    try {
      found[decoded.keyword] = parseCardPayload(decoded.keyword, decoded.text);
    } catch (err) {
      errors.push(err.message);
    }
  }
  for (const key of CARD_CHUNKS) {
    if (found[key]) return { key, card: found[key], keys: Object.keys(found), errors };
  }
  return Object.keys(found).length || errors.length
    ? { key: null, card: null, keys: Object.keys(found), errors }
    : null;
}

/** 去掉卡块，得到干净的图片（存头像用）。 */
export function stripCardChunks(buf) {
  const { chunks } = readPng(buf);
  const keep = chunks.filter((ch) => {
    const decoded = decodeTextChunk(ch.type, ch.data);
    return !(decoded && CARD_CHUNKS.includes(decoded.keyword));
  });
  const parts = [PNG_SIG];
  for (const ch of keep) parts.push(buf.subarray(ch.offset, ch.offset + 12 + ch.length));
  return Buffer.concat(parts);
}

/**
 * 把卡写进 PNG，插在 IHDR 之后（图片头必须第一块）。
 * 默认先删掉同名卡块再插，避免同一张卡出现两次；chara 与 ccv3 可共存（V3 优先）。
 */
export function embedCard(buf, card, { key = 'ccv3', replace = true } = {}) {
  if (!CARD_CHUNKS.includes(key)) throw new Error(`块名只能是 ${CARD_CHUNKS.join(' / ')}，收到 ${key}`);
  if (!isPng(buf)) throw new Error('不是 PNG：文件签名不对');
  const json = typeof card === 'string' ? card : JSON.stringify(card);
  const payload = Buffer.concat([
    Buffer.from(`${key}\0`, 'latin1'),
    Buffer.from(Buffer.from(json, 'utf8').toString('base64'), 'latin1'),
  ]);
  const chunk = makeChunk('tEXt', payload);

  const { chunks } = readPng(buf);
  if (chunks[0]?.type !== 'IHDR') throw new Error('PNG 结构损坏：第一块不是 IHDR');

  let kept = chunks;
  if (replace) {
    kept = chunks.filter((ch) => {
      if (ch.type !== 'tEXt' && ch.type !== 'iTXt' && ch.type !== 'zTXt') return true;
      const decoded = decodeTextChunk(ch.type, ch.data);
      return !(decoded && decoded.keyword === key);
    });
  }
  const parts = [PNG_SIG];
  kept.forEach((ch, i) => {
    parts.push(buf.subarray(ch.offset, ch.offset + 12 + ch.length));
    if (i === 0) parts.push(chunk);   // IHDR 之后立刻放卡块
  });
  return Buffer.concat(parts);
}

/** 生成一张 1x1 透明 PNG（新卡没立绘时当占位）。 */
export function blankPng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}
