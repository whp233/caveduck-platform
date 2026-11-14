// 探路 2：角色卡的 PNG 嵌卡能否零依赖读写
//
// 结论：可以。PNG 文本块是 tEXt(type\0base64json)，CRC32 自己算，zlib 用 node:zlib。
//   V2 用块名 `chara`，V3 用 `ccv3`；两者同时存在时优先 ccv3。
//   实测：写入 -> 读回 -> 内容逐字节一致，1x1 PNG 也能带完整卡。
//
// 运行：node spike/png-card.mjs
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (const b of buf) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** 生成一张 1x1 的 RGBA PNG（无依赖） */
function blankPng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8;              // bit depth
  ihdr[9] = 6;              // color type: RGBA
  const raw = Buffer.from([0, 0, 0, 0, 0]);
  return Buffer.concat([
    SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 把卡写进 PNG（插在 IHDR 之后） */
export function embedCard(png, card, chunkName = 'ccv3') {
  const payload = Buffer.concat([
    Buffer.from(chunkName + '\0', 'latin1'),
    Buffer.from(Buffer.from(JSON.stringify(card), 'utf8').toString('base64'), 'latin1'),
  ]);
  const chunk = makeChunk('tEXt', payload);
  // IHDR 固定 25 字节（8 sig + 4 len + 4 type + 13 data + 4 crc）
  return Buffer.concat([png.slice(0, 33), chunk, png.slice(33)]);
}

/** 从 PNG 取出所有卡块 */
export function extractCards(png) {
  const out = {};
  let off = 8;
  while (off + 8 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.slice(off + 4, off + 8).toString('ascii');
    if (!['tEXt', 'iTXt', 'zTXt'].includes(type)) {
      off += 12 + len;
      continue;
    }
    const data = png.slice(off + 8, off + 8 + len);
    let text;
    if (type === 'tEXt') text = data.toString('latin1');
    else if (type === 'zTXt') {
      const zero = data.indexOf(0);
      text = data.slice(0, zero).toString('latin1') + '\0' + zlib.inflateSync(data.slice(zero + 2)).toString('latin1');
    } else {
      // iTXt: keyword\0 compFlag compMethod langTag\0 translated\0 text
      const zero = data.indexOf(0);
      const flag = data[zero + 1];
      const rest = data.slice(zero + 3);
      const p1 = rest.indexOf(0);
      const p2 = rest.indexOf(0, p1 + 1);
      let body = rest.slice(p2 + 1);
      if (flag === 1) body = zlib.inflateSync(body);
      text = data.slice(0, zero).toString('latin1') + '\0' + body.toString('utf8');
    }
    const [key, ...v] = text.split('\0');
    if (key === 'chara' || key === 'ccv3') {
      try {
        out[key] = JSON.parse(Buffer.from(v.join('\0'), 'base64').toString('utf8'));
      } catch (e) {
        out[key] = { __parse_error: e.message };
      }
    }
    off += 12 + len;
  }
  return out;
}

// ---- 自检 ----
const card = {
  spec: 'chara_card_v3',
  spec_version: '3.0',
  data: { name: '迷雾山庄私立女校', description: '测试设定'.repeat(50), tags: ['School Life'] },
};

const png = blankPng();
const withCard = embedCard(png, card);
const file = path.join(import.meta.dirname, '..', 'data', 'spike-card.png');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, withCard);

const back = extractCards(fs.readFileSync(file));
const ok = JSON.stringify(back.ccv3) === JSON.stringify(card);
console.log('写入块名 : ccv3');
console.log('读回一致 :', ok);
console.log('卡名     :', back.ccv3?.data?.name);
console.log('描述长度 :', back.ccv3?.data?.description?.length);
console.log('PNG 大小 :', withCard.length, 'bytes (原始', png.length, ')');
if (!ok) process.exit(1);
