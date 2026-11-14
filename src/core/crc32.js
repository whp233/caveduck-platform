// CRC-32（IEEE 802.3，PNG / zip 都是这个）。零依赖，表驱动。
//
// PNG 每个块的 CRC、zip 每个条目的 CRC 都用它，所以抽出来共用一份。
const TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** @param {Buffer|Uint8Array} buf @returns {number} 无符号 32 位 */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
