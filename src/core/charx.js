// zip + CHARX（.charx）读写。零依赖。
//
// CHARX 是生态里的「卡 + 资源」容器：zip 里一个 card.json，加上 assets/ 下的图。
// 这里只用本地头 + 中央目录 + EOCD 三件套（spike/charx.mjs 实测通过），
// 压缩用 node:zlib 的 deflateRawSync（方法号 8），不压缩用 STORE（方法号 0）。
// 不写 zip64、不写加密 —— 卡包不需要，遇到就明确报错而不是读出坏数据。
import zlib from 'node:zlib';
import { crc32 } from './crc32.js';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/** entries: [{ name, data: Buffer, compress?: boolean }] → zip Buffer */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    if (!e?.name || !Buffer.isBuffer(e.data)) throw new Error('zip 条目需要 name 和 Buffer 类型的 data');
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    let body = e.data;
    let method = 0;
    if (e.compress) {
      const deflated = zlib.deflateRawSync(e.data);
      if (deflated.length < e.data.length) {
        body = deflated;
        method = 8;
      }
    }

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(SIG_LOCAL, 0);
    lh.writeUInt16LE(20, 4);           // version needed
    lh.writeUInt16LE(0x0800, 6);       // flags: 文件名 UTF-8
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);           // time
    lh.writeUInt16LE(0x21, 12);        // date: 1980-01-01（固定，输出可复现）
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(SIG_CENTRAL, 0);
    ch.writeUInt16LE(20, 4);           // version made by
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);           // external attrs
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

export function isZip(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 22 && buf.readUInt32LE(0) === SIG_LOCAL;
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/**
 * 读 zip。返回 [{ name, data, method, crc, size }]。
 * 只支持 store / deflate；CRC 一律校验，坏一个就抛（导入坏卡是静默数据损坏的开始）。
 */
export function readZipEntries(buf) {
  if (!isZip(buf)) throw new Error('不是 zip：找不到本地文件头');
  const eo = findEocd(buf);
  if (eo < 0) throw new Error('不是合法的 zip（找不到 EOCD）');
  if (buf.readUInt16LE(eo + 4) !== 0 || buf.readUInt16LE(eo + 6) !== 0) throw new Error('不支持分卷 zip');
  const count = buf.readUInt16LE(eo + 10);
  const centralSize = buf.readUInt32LE(eo + 12);
  let off = buf.readUInt32LE(eo + 16);
  if (count === 0xffff || off === 0xffffffff || centralSize === 0xffffffff) {
    throw new Error('不支持 zip64（条目数或偏移溢出）');
  }

  const out = [];
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== SIG_CENTRAL) {
      throw new Error('zip 中央目录损坏');
    }
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const nameBuf = buf.subarray(off + 46, off + 46 + nameLen);
    const name = flags & 0x0800 ? nameBuf.toString('utf8') : nameBuf.toString('latin1');

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== SIG_LOCAL) {
      throw new Error(`zip 条目 ${name} 的本地头损坏`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    if (start + csize > buf.length) throw new Error(`zip 条目 ${name} 数据被截断`);
    const raw = buf.subarray(start, start + csize);

    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`zip 条目 ${name} 用了不支持的压缩方法 ${method}`);
    if (data.length !== usize) throw new Error(`zip 条目 ${name} 解压后长度不符（${data.length} != ${usize}）`);
    if (crc32(data) !== crc) throw new Error(`zip 条目 ${name} CRC 校验失败`);

    out.push({ name, data, method, crc, size: usize });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 便捷版：{ name: Buffer }（跳过目录条目）。 */
export function readZip(buf) {
  const files = {};
  for (const e of readZipEntries(buf)) {
    if (!e.name.endsWith('/')) files[e.name] = e.data;
  }
  return files;
}

// ---------------------------------------------------------------------------
// CHARX
// ---------------------------------------------------------------------------
export const CHARX_CARD_ENTRY = 'card.json';

/** 把卡（+资源）打成 .charx Buffer。资源名形如 `assets/icon/main.png`。 */
export function packCharx(card, assets = []) {
  const entries = [{
    name: CHARX_CARD_ENTRY,
    data: Buffer.from(JSON.stringify(card, null, 1), 'utf8'),
    compress: true,
  }];
  for (const a of assets) {
    if (!a?.name) continue;
    entries.push({
      name: a.name,
      data: Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data),
      compress: a.compress !== false,
    });
  }
  return makeZip(entries);
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;

/**
 * 解 .charx。返回 { card, files: Map<name, Buffer>, assetList, avatar }。
 * avatar 是给头像用的那张图：优先卡里声明的 icon，其次 assets/icon/*，再次任意图。
 */
export function unpackCharx(buf) {
  const entries = readZipEntries(buf);
  const files = new Map();
  for (const e of entries) if (!e.name.endsWith('/')) files.set(e.name, e.data);

  const cardEntry = pickCardEntry(files);
  if (!cardEntry) throw new Error('charx 里没有 card.json');
  let card;
  try {
    card = JSON.parse(cardEntry.data.toString('utf8'));
  } catch (err) {
    throw new Error(`charx 的 card.json 不是合法 JSON：${err.message}`);
  }

  const assetList = [...files.keys()].filter((n) => n !== cardEntry.name);
  const iconFromCard = (card?.data?.assets ?? [])
    .filter((a) => a && typeof a.uri === 'string' && a.type === 'icon')
    .map((a) => embeddedPath(a.uri))
    .find((p) => p && files.has(p));
  const iconByName = assetList.find((n) => /(^|\/)icon\//i.test(n) && IMAGE_EXT.test(n));
  const anyImage = assetList.find((n) => IMAGE_EXT.test(n));
  const avatarName = iconFromCard || iconByName || anyImage || null;

  return {
    card,
    files,
    assetList,
    cardEntry: cardEntry.name,
    avatar: avatarName ? { name: avatarName, data: files.get(avatarName) } : null,
  };
}

function pickCardEntry(files) {
  if (files.has(CHARX_CARD_ENTRY)) return { name: CHARX_CARD_ENTRY, data: files.get(CHARX_CARD_ENTRY) };
  const named = [...files.keys()].filter((n) => /(^|\/)card\.json$/i.test(n));
  for (const n of named) return { name: n, data: files.get(n) };
  for (const [name, data] of files) {
    if (!/\.json$/i.test(name)) continue;
    try {
      const v = JSON.parse(data.toString('utf8'));
      if (v && typeof v === 'object' && (v.name || v.data?.name)) return { name, data };
    } catch { /* 不是卡，继续找 */ }
  }
  return null;
}

/** `embeded://assets/icon/main.png` → `assets/icon/main.png`（生态里就是这个拼写）。 */
export function embeddedPath(uri) {
  const m = /^(?:embeded|embedded):\/\/(.+)$/i.exec(String(uri).trim());
  return m ? decodeURIComponent(m[1]) : null;
}
