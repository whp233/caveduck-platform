// 探路 3：CHARX（.charx = zip 内含 card.json + assets）能否零依赖读写
// 结论：可以。zip 用 STORE（不压缩）最省事，只需手写本地头 + 中央目录 + EOCD；
//       要压缩时用 node:zlib 的 deflateRawSync，方法号 8。
// 运行：node spike/charx.mjs
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let crc = 0xffffffff;
  for (const b of buf) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** files: [{ name, data: Buffer, compress?: boolean }] -> Buffer */
export function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const nameLen = nameBuf.length;
    const crc = crc32(f.data);
    let body = f.data;
    let method = 0;
    if (f.compress) {
      const deflated = zlib.deflateRawSync(f.data);
      if (deflated.length < f.data.length) {
        body = deflated;
        method = 8;
      }
    }

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version needed
    lh.writeUInt16LE(0, 6);           // flags
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);          // time
    lh.writeUInt16LE(0x21, 12);       // date (1980-01-01)
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameLen, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);          // version made by
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameLen, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);          // external attrs
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameLen + body.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** 解析 zip（只支持 store / deflate，够用） */
export function readZip(buf) {
  // 找 EOCD
  let eo = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eo = i; break; }
  }
  if (eo < 0) throw new Error('不是合法的 zip（找不到 EOCD）');
  const count = buf.readUInt16LE(eo + 10);
  let off = buf.readUInt32LE(eo + 16);
  const out = {};

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');

    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(dataStart, dataStart + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    if (crc32(data) !== crc) throw new Error(`${name} CRC 校验失败`);
    out[name] = data;
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// ---- 自检：打一个带卡和立绘的 charx ----
const card = {
  spec: 'chara_card_v3',
  spec_version: '3.0',
  data: {
    name: '迷雾山庄私立女校',
    description: '测试设定'.repeat(200),
    assets: [{ type: 'icon', name: 'main', uri: 'embeded://assets/icon/main.png', ext: 'png' }],
  },
};
const fakeIcon = Buffer.alloc(2048, 7);
const zip = makeZip([
  { name: 'card.json', data: Buffer.from(JSON.stringify(card, null, 1), 'utf8'), compress: true },
  { name: 'assets/icon/main.png', data: fakeIcon, compress: true },
]);

const dir = path.join(import.meta.dirname, '..', 'data');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'spike-card.charx');
fs.writeFileSync(file, zip);

const back = readZip(fs.readFileSync(file));
const parsed = JSON.parse(back['card.json'].toString('utf8'));

console.log('条目      :', Object.keys(back).join(', '));
console.log('card.json :', back['card.json'].length, 'bytes (压缩后)');
console.log('icon      :', back['assets/icon/main.png'].length, 'bytes');
console.log('卡名      :', parsed.data.name);
console.log('CRC 校验  : 全部通过');
console.log('charx 大小:', zip.length, 'bytes');
console.log('与原始卡一致:', JSON.stringify(parsed) === JSON.stringify(card));
