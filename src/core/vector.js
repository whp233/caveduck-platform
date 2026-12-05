// 向量与检索融合的纯逻辑：编码 / 余弦 / Top-K / RRF / 正文指纹。
//
// 这里不碰数据库、不发网络请求 —— 换 provider、换网关都不影响这一层，
// 测试也可以完全离线跑。
//
// 为什么用 Float32：embedding 服务返回的是 float32 精度，用 float64 存只是把
// 噪声位也存下来（体积翻倍、余弦值不变）。BLOB 里统一小端 float32。

/** FNV-1a 32 位，输出 8 位十六进制。只用来判断「正文变没变」，不做安全用途。 */
export function hashText(text) {
  const s = String(text ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 接受 number[] / Float32Array / Float64Array，统一成 Float32Array。 */
export function toFloat32(vec) {
  if (vec instanceof Float32Array) return vec;
  if (Array.isArray(vec) || ArrayBuffer.isView(vec)) return Float32Array.from(vec);
  throw new TypeError('向量必须是数组或 TypedArray');
}

/** Float32Array -> Buffer（小端）。数据库里存这个。 */
export function encodeVector(vec) {
  const arr = toFloat32(vec);
  const buf = Buffer.alloc(arr.length * 4);
  for (let i = 0; i < arr.length; i++) buf.writeFloatLE(arr[i], i * 4);
  return buf;
}

/** Buffer / Uint8Array / ArrayBuffer -> Float32Array（小端）。长度必须是 4 的倍数。 */
export function decodeVector(buf) {
  if (!buf) throw new TypeError('向量 BLOB 无效');
  // node:sqlite 的 BLOB 是 Uint8Array 而不是 Buffer —— 不能假设有 readFloatLE
  const bytes = buf instanceof ArrayBuffer
    ? new Uint8Array(buf)
    : (ArrayBuffer.isView(buf) ? buf : null);
  if (!bytes) throw new TypeError('向量 BLOB 必须是 Buffer / Uint8Array / ArrayBuffer');
  if (bytes.length % 4 !== 0) throw new Error(`向量 BLOB 长度 ${bytes.length} 不是 4 的倍数`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

export function dot(a, b) {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

export function norm(a) {
  return Math.sqrt(dot(a, a));
}

/** 余弦相似度。维数不一致或任一向量为零向量时返回 0（而不是截断误算或 NaN）。 */
export function cosine(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return 0;
  return dot(a, b) / (na * nb);
}

/** 单位化；零向量原样返回（调用方按 cosine 处理）。 */
export function normalizeVector(vec) {
  const arr = toFloat32(vec);
  const n = norm(arr);
  if (!n) return arr;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / n;
  return out;
}

/**
 * 按分数取前 k 条。稳定：分数相同按 id 升序，避免每次结果顺序抖动。
 * @param {Array<{id:any, score:number}>} rows
 */
export function topK(rows, k = 5) {
  const n = Math.max(0, Number(k) || 0);
  return [...rows]
    .sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)))
    .slice(0, n);
}

/**
 * Reciprocal Rank Fusion：把多路检索结果按名次融合。
 *
 * 为什么用 RRF 而不是把 bm25 与余弦相加：两者量纲不同（bm25 越低越好、余弦越大越好），
 * 归一化会把长尾差异抹平。RRF 只看名次，对异构检索器最稳。
 *
 * @param {Array<Array<any>>} lists 每路结果，元素可以是 id 或 {id}
 * @param {{k?:number, weights?:number[]}} opts
 * @returns {Array<{id:any, score:number, ranks:Array<{list:number, rank:number}>}>}
 */
export function rrfFuse(lists = [], { k = 60, weights = [] } = {}) {
  const acc = new Map();
  lists.forEach((list, li) => {
    const w = Number(weights[li] ?? 1) || 0;
    if (!w) return;
    (Array.isArray(list) ? list : []).forEach((item, rank) => {
      const id = item !== null && typeof item === 'object' ? item.id : item;
      if (id === undefined || id === null || id === '') return;
      const cur = acc.get(id) ?? { id, score: 0, ranks: [] };
      cur.score += w / (k + rank + 1);
      cur.ranks.push({ list: li, rank });
      acc.set(id, cur);
    });
  });
  return [...acc.values()].sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)));
}
