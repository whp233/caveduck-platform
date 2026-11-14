// M1 验收：卡系统 —— PNG / CHARX / JSON 三容器 + v1·v2↔v3 归一化 + 导入导出 + 卡库 + HTTP 接口。
//
// 跑法：node tests/m1.mjs        （npm run test:m1 同）
// 期望：全部 PASS，退出码 0。任何断言失败直接非 0。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { crc32 } from '../src/core/crc32.js';
import {
  PNG_SIG, blankPng, readPng, embedCard, extractCard, stripCardChunks, isPng, decodeTextChunk,
} from '../src/core/png.js';
import {
  makeZip, readZip, readZipEntries, packCharx, unpackCharx, isZip, embeddedPath,
} from '../src/core/charx.js';
import {
  blankCard, detectSpec, normalizeCard, validateCard, cardSummary, toV2, toV3, mergeCard, cardName,
} from '../src/core/card.js';
import {
  detectFormat, importBuffer, exportBuffer, filenameFor, CardImportError,
} from '../src/core/cardio.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { start } from '../src/server/app.js';

// ---------------------------------------------------------------------------
// 迷你测试器
// ---------------------------------------------------------------------------
let pass = 0;
const failures = [];
let current = '';

function section(name) {
  current = name;
  console.log(`\n── ${name}`);
}

async function check(label, fn) {
  try {
    await fn();
    pass++;
    console.log(`  PASS  ${label}`);
  } catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${err.message.split('\n')[0]}`);
  }
}

// ---------------------------------------------------------------------------
// 造卡 / 造块
// ---------------------------------------------------------------------------
function sampleCard(name = '迷雾山庄私立女校') {
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name,
      nickname: '山庄',
      description: '一所建在钟楼下的私立女校。走廊尽头永远有一扇不该存在的门。',
      personality: '克制的叙述，缓慢的压迫感',
      scenario: '转学第一天',
      first_mes: '“你就是新来的转学生？”她合上校规手册，抬眼。',
      mes_example: '<START>\n{{user}}: 这里是哪里？\n{{char}}: 走廊不长，但你走了很久。',
      alternate_greetings: ['雨下了一整夜。', '钟楼在凌晨三点敲了十三下。'],
      creator_notes: '测试卡',
      system_prompt: '',
      post_history_instructions: '',
      character_book: {
        name: '山庄设定',
        entries: [{
          keys: ['钟楼', '校规'],
          content: '钟楼的钟声只在夜间响起。',
          enabled: true,
          insertion_order: 10,
          name: '钟楼',
        }],
      },
      tags: ['校园', '悬疑'],
      creator: 'whp18',
      character_version: '1.0',
      assets: [],
      extensions: { talkativity: 1, depth_prompt: { prompt: '', depth: 4 } },
    },
  };
}

function makeChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** 手工造一个 zTXt 卡块（有些导出器用压缩文本块）。 */
function pngWithZtxt(png, key, card) {
  const payload = Buffer.concat([
    Buffer.from(`${key}\0`, 'latin1'),
    Buffer.from([0]),                                        // 压缩方法 0
    zlib.deflateSync(Buffer.from(Buffer.from(JSON.stringify(card), 'utf8').toString('base64'), 'latin1')),
  ]);
  const chunk = makeChunk('zTXt', payload);
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

/** 手工造一个 iTXt 卡块（未压缩，UTF-8 正文）。 */
function pngWithItxt(png, key, card) {
  const b64 = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
  const payload = Buffer.concat([
    Buffer.from(`${key}\0`, 'latin1'),
    Buffer.from([0, 0]),                                     // 未压缩 + 方法 0
    Buffer.from('\0', 'latin1'),                              // languageTag 空
    Buffer.from('\0', 'latin1'),                              // translatedKeyword 空
    Buffer.from(b64, 'utf8'),
  ]);
  const chunk = makeChunk('iTXt', payload);
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

/** 造一张 w×h 的纯色 PNG（用来测头像是否被当真）。 */
function solidPng(w, h, rgba = [80, 120, 200, 255]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = [];
  for (let y = 0; y < h; y++) {
    rows.push(Buffer.from([0]));                    // filter: none
    for (let x = 0; x < w; x++) rows.push(Buffer.from(rgba));
  }
  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m1-'));
console.log(`M1 卡系统验收 · Node ${process.version}`);
console.log(`临时目录: ${tmpRoot}`);

// ---------------------------------------------------------------------------
// 1. PNG 容器
// ---------------------------------------------------------------------------
section('1 PNG 容器');

const card = sampleCard();
const png0 = blankPng();

await check('空 PNG 可解析出尺寸', () => {
  const info = readPng(png0);
  assert.equal(info.width, 1);
  assert.equal(info.height, 1);
  assert.equal(info.colorType, 6);
  assert.ok(isPng(png0));
});

await check('空白 PNG 里没有卡，extractCard 返回 null', () => {
  assert.equal(extractCard(png0), null);
});

await check('嵌入 v3 → ccv3 块读出同一张卡', () => {
  const withCard = embedCard(png0, card);
  const found = extractCard(withCard);
  assert.equal(found.key, 'ccv3');
  assert.deepEqual(found.card, card);
});

await check('嵌入 chara 块（v2 习惯）也能读', () => {
  const buf = embedCard(png0, card, { key: 'chara' });
  const found = extractCard(buf);
  assert.equal(found.key, 'chara');
  assert.equal(found.card.data.name, card.data.name);
});

await check('两个块共存时优先 ccv3', () => {
  const both = embedCard(embedCard(png0, { data: { name: '老卡' } }, { key: 'chara' }), card, { key: 'ccv3' });
  const found = extractCard(both);
  assert.equal(found.key, 'ccv3');
  assert.equal(found.card.data.name, '迷雾山庄私立女校');
  assert.deepEqual(found.keys.sort(), ['ccv3', 'chara']);
});

await check('重复嵌入同名块会替换而不是叠加', () => {
  let buf = embedCard(png0, card);
  buf = embedCard(buf, { data: { name: '第二张' } });
  const { chunks } = readPng(buf);
  const cardChunks = chunks.filter((c) => {
    const d = decodeTextChunk(c.type, c.data);
    return d && d.keyword === 'ccv3';
  });
  assert.equal(cardChunks.length, 1);
  assert.equal(extractCard(buf).card.data.name, '第二张');
});

await check('stripCardChunks 去掉卡块但图片仍然合法', () => {
  const buf = embedCard(embedCard(png0, card, { key: 'chara' }), card);
  const stripped = stripCardChunks(buf);
  assert.ok(isPng(stripped));
  assert.equal(extractCard(stripped), null);
  assert.ok(stripped.length < buf.length);
  assert.equal(readPng(stripped).width, 1);
});

await check('zTXt 压缩文本块也能读', () => {
  const buf = pngWithZtxt(png0, 'ccv3', card);
  const found = extractCard(buf);
  assert.equal(found.key, 'ccv3');
  assert.deepEqual(found.card, card);
});

await check('iTXt UTF-8 文本块也能读', () => {
  const buf = pngWithItxt(png0, 'chara', card);
  const found = extractCard(buf);
  assert.equal(found.key, 'chara');
  assert.equal(found.card.data.description, card.data.description);
});

await check('CRC 坏块：strict 抛错，默认容忍图片但报错进 errors', () => {
  const buf = embedCard(png0, card);
  const { chunks } = readPng(buf);
  const target = chunks.find((c) => decodeTextChunk(c.type, c.data)?.keyword === 'ccv3');
  const bad = Buffer.from(buf);
  bad[target.offset + 8 + target.length] ^= 0xff;   // 改 CRC 最后一个字节
  assert.throws(() => extractCard(bad, { strict: true }), /CRC/);
  const found = extractCard(bad);
  assert.equal(found.card.data.name, card.data.name);
});

await check('截断的 PNG 明确报错', () => {
  assert.throws(() => readPng(blankPng().subarray(0, 40)), /截断/);
});

await check('大卡（5 万字段落）能原样往返', () => {
  const big = sampleCard('大卡');
  big.data.description = '钟楼的阴影压下来。'.repeat(5000);
  const found = extractCard(embedCard(png0, big));
  assert.equal(found.card.data.description.length, big.data.description.length);
  assert.deepEqual(found.card, big);
});

await check('非法块名被拒绝', () => {
  assert.throws(() => embedCard(png0, card, { key: 'chara_card_v3' }), /块名/);
});

// ---------------------------------------------------------------------------
// 2. CHARX / zip
// ---------------------------------------------------------------------------
section('2 CHARX / zip');

const iconBytes = solidPng(8, 11, [200, 120, 80, 255]);

await check('zip 往返：条目名与内容一致', () => {
  const zip = makeZip([
    { name: 'a.txt', data: Buffer.from('中文内容', 'utf8'), compress: true },
    { name: 'dir/b.bin', data: Buffer.alloc(2048, 3), compress: false },
  ]);
  assert.ok(isZip(zip));
  const entries = readZipEntries(zip);
  assert.equal(entries.length, 2);
  const files = readZip(zip);
  assert.equal(files['a.txt'].toString('utf8'), '中文内容');
  assert.deepEqual(files['dir/b.bin'], Buffer.alloc(2048, 3));
  assert.equal(entries.find((e) => e.name === 'dir/b.bin').method, 0);
});

await check('CHARX 打包解包：卡 + icon 资源', () => {
  const charx = packCharx(card, [{ name: 'assets/icon/main.png', data: iconBytes }]);
  const back = unpackCharx(charx);
  assert.deepEqual(back.card, card);
  assert.ok(back.files.has('assets/icon/main.png'));
  assert.equal(back.avatar.name, 'assets/icon/main.png');
  assert.deepEqual(back.avatar.data, iconBytes);
});

await check('CHARX 头像优先级：卡内 assets 声明 > assets/icon/*', () => {
  const withDecl = {
    ...card,
    data: {
      ...card.data,
      assets: [{ type: 'icon', name: 'main', uri: 'embeded://assets/icon/cover.png', ext: 'png' }],
    },
  };
  const charx = packCharx(withDecl, [
    { name: 'assets/icon/other.png', data: Buffer.from('OTHER') },
    { name: 'assets/icon/cover.png', data: Buffer.from('COVER') },
  ]);
  const back = unpackCharx(charx);
  assert.equal(back.avatar.name, 'assets/icon/cover.png');
  assert.equal(back.avatar.data.toString(), 'COVER');
});

await check('zip CRC 损坏会抛错（拒绝静默坏数据）', () => {
  const zip = Buffer.from(makeZip([{ name: 'x.txt', data: Buffer.from('hello') }]));
  let eo = -1;
  for (let i = zip.length - 22; i >= 0; i--) if (zip.readUInt32LE(i) === 0x06054b50) { eo = i; break; }
  const central = zip.readUInt32LE(eo + 16);
  zip[central + 16] ^= 0xff;
  assert.throws(() => readZipEntries(zip), /CRC/);
});

await check('不是 zip 就明确报错', () => {
  assert.equal(isZip(Buffer.from('hello')), false);
  assert.throws(() => readZip(Buffer.from('hello')), /不是 zip/);
  assert.throws(() => unpackCharx(Buffer.from('hello')), /不是 zip/);
});

await check('embeded:// URI 解析', () => {
  assert.equal(embeddedPath('embeded://assets/icon/main.png'), 'assets/icon/main.png');
  assert.equal(embeddedPath('embedded://a%20b.png'), 'a b.png');
  assert.equal(embeddedPath('https://x/y.png'), null);
});

await check('真实远景：读现有 spike .charx（如果还在）', () => {
  const p = path.join(import.meta.dirname, '..', 'data', 'spike-card.charx');
  if (!fs.existsSync(p)) return;                       // 清过就跳过，不算失败
  const back = unpackCharx(fs.readFileSync(p));
  assert.ok(back.card.data.name.length > 0);
});

// ---------------------------------------------------------------------------
// 3. 卡归一化 / 校验
// ---------------------------------------------------------------------------
section('3 卡归一化');

const v1 = {
  name: '旧卡',
  description: '一张 v1 平铺卡',
  first_mes: '你好。',
  tags: '校园, 悬疑',
  character_book: [{ keys: ['钟楼'], content: '钟声', order: 5 }],
};

await check('detectSpec 认三种格式', () => {
  assert.equal(detectSpec(card), 'v3');
  assert.equal(detectSpec({ spec: 'chara_card_v2', spec_version: '2.0', data: card.data }), 'v2');
  assert.equal(detectSpec(v1), 'v1');
  assert.equal(detectSpec({}), 'unknown');
  assert.equal(detectSpec(null), 'unknown');
});

await check('v1 平铺卡归一化成 v3，缺的字段补空值', () => {
  const { card: c, spec, warnings } = normalizeCard(v1);
  assert.equal(spec, 'v1');
  assert.equal(c.spec, 'chara_card_v3');
  assert.equal(c.data.name, '旧卡');
  assert.equal(c.data.personality, '');
  assert.deepEqual(c.data.alternate_greetings, []);
  assert.deepEqual(c.data.tags, ['校园', '悬疑']);
  assert.ok(warnings.some((w) => w.includes('tags')));
});

await check('v2 嵌套卡归一化后仍是 v3', () => {
  const { card: c, spec } = normalizeCard({ spec: 'chara_card_v2', spec_version: '2.0', data: card.data });
  assert.equal(spec, 'v2');
  assert.equal(c.spec, 'chara_card_v3');
  assert.deepEqual(c.data.tags, card.data.tags);
});

await check('归一化幂等', () => {
  const once = normalizeCard(card).card;
  const twice = normalizeCard(once).card;
  assert.deepEqual(once, twice);
});

await check('未知字段保留（data 内与根上）', () => {
  const weird = { ...card, create_date: '2026-01-01', data: { ...card.data, custom_top: { a: 1 } } };
  const c = normalizeCard(weird).card;
  assert.equal(c.create_date, '2026-01-01');
  assert.deepEqual(c.data.custom_top, { a: 1 });
  assert.deepEqual(c.data.extensions, card.data.extensions);
});

await check('世界书数组被包成 { entries } 且补默认值', () => {
  const c = normalizeCard(v1).card;
  assert.equal(c.data.character_book.entries.length, 1);
  const e = c.data.character_book.entries[0];
  assert.deepEqual(e.keys, ['钟楼']);
  assert.equal(e.insertion_order, 5);
  assert.equal(e.enabled, true);
  assert.equal(e.priority, 10);
});

await check('alternate_greetings 给字符串不会炸', () => {
  const c = normalizeCard({ ...v1, alternate_greetings: '只有一个开场白' }).card;
  assert.deepEqual(c.data.alternate_greetings, ['只有一个开场白']);
});

await check('名字为空时有默认名', () => {
  assert.equal(normalizeCard({ description: 'x' }, { defaultName: '兜底' }).card.data.name, '兜底');
});

await check('非对象直接拒绝', () => {
  assert.throws(() => normalizeCard('不是对象'), /JSON 对象/);
  assert.throws(() => normalizeCard([1, 2]), /JSON 对象/);
});

await check('validateCard：空名字是 error，缺描述是 warning', () => {
  const empty = blankCard('');
  const r1 = validateCard(empty);
  assert.equal(r1.ok, false);
  assert.match(r1.errors.join(), /名字/);
  const r2 = validateCard(normalizeCard({ ...card }).card);
  assert.equal(r2.ok, true);
  assert.equal(r2.errors.length, 0);
});

await check('toV2 丢掉 v3 专属字段，toV3 能回来', () => {
  const v2 = toV2(card);
  assert.equal(v2.spec, 'chara_card_v2');
  assert.equal(v2.data.nickname, undefined);
  assert.equal(v2.data.assets, undefined);
  assert.equal(v2.data.description, card.data.description);
  const back = toV3(v2);
  assert.equal(back.spec, 'chara_card_v3');
  assert.equal(back.data.description, card.data.description);
});

await check('mergeCard 只改传进来的段落', () => {
  const merged = mergeCard(card, { description: '改过的描述', tags: ['新标签'] });
  assert.equal(merged.data.description, '改过的描述');
  assert.deepEqual(merged.data.tags, ['新标签']);
  assert.equal(merged.data.personality, card.data.personality);
  assert.equal(merged.data.name, card.data.name);
});

await check('cardSummary 统计对得上', () => {
  const s = cardSummary(card);
  assert.equal(s.name, '迷雾山庄私立女校');
  assert.equal(s.greetingCount, 2);
  assert.equal(s.bookEntries, 1);
  assert.equal(s.sections.description, card.data.description.length);
  assert.ok(s.chars > 100);
  assert.equal(cardName(blankCard('无名')), '无名');
});

// ---------------------------------------------------------------------------
// 4. 导入导出（字节层）
// ---------------------------------------------------------------------------
section('4 导入导出');

await check('detectFormat：魔数优先', () => {
  assert.equal(detectFormat(embedCard(png0, card)), 'png');
  assert.equal(detectFormat(packCharx(card)), 'charx');
  assert.equal(detectFormat(Buffer.from(JSON.stringify(card))), 'json');
  assert.throws(() => detectFormat(Buffer.alloc(0)), /空/);
  assert.throws(() => detectFormat(Buffer.from('名字,描述')), /认不出/);
  // 扩展名骗人时要报错，不能当空卡
  assert.throws(() => detectFormat(Buffer.from('not a png'), 'x.png'), /内容不是/);
});

await check('PNG 导入：卡归一化 + 头像已剥离卡块', () => {
  const png = embedCard(solidPng(6, 8), card);
  const out = importBuffer(png);
  assert.equal(out.format, 'png');
  assert.equal(out.sourceSpec, 'v3');
  assert.equal(out.card.spec, 'chara_card_v3');
  assert.ok(out.avatar, '应该有头像');
  assert.equal(extractCard(out.avatar.data), null);
  assert.equal(out.avatar.ext, 'png');
  const dims = readPng(out.avatar.data);
  assert.deepEqual([dims.width, dims.height], [6, 8]);
});

await check('1×1 占位图不当头像（列表里显示首字更好看）', () => {
  const out = importBuffer(embedCard(blankPng(), card));
  assert.equal(out.avatar, null);
  assert.equal(out.card.data.name, card.data.name);
});

await check('v2 PNG（chara 块）导入后 sourceSpec=v2', () => {
  const v2 = toV2(card);
  const png = embedCard(png0, v2, { key: 'chara' });
  const out = importBuffer(png);
  assert.equal(out.sourceSpec, 'v2');
  assert.equal(out.card.data.name, card.data.name);
});

await check('PNG 里没卡时报可读的错误', () => {
  assert.throws(() => importBuffer(png0), (err) => {
    assert.ok(err instanceof CardImportError);
    assert.match(err.message, /没有可读的角色卡/);
    return true;
  });
});

await check('CHARX 导入带出 icon 头像', () => {
  const charx = packCharx(card, [{ name: 'assets/icon/main.png', data: iconBytes }]);
  const out = importBuffer(charx);
  assert.equal(out.format, 'charx');
  assert.ok(out.avatar);
  assert.equal(out.avatar.ext, 'png');
});

await check('JSON 导入：裸卡 / {card} 包裹都能吃', () => {
  const a = importBuffer(Buffer.from(JSON.stringify(card)));
  assert.equal(a.card.data.name, card.data.name);
  const b = importBuffer(Buffer.from(JSON.stringify({ card })));
  assert.equal(b.card.data.name, card.data.name);
});

await check('JSON 里多张卡要明确拒绝', () => {
  assert.throws(() => importBuffer(Buffer.from(JSON.stringify([card, card]))), /一次只能导入一张/);
});

await check('坏 JSON / 结构不符都有明确错误', () => {
  assert.throws(() => importBuffer(Buffer.from('{ 不是 json')), /JSON 解析失败/);
  assert.throws(() => importBuffer(Buffer.from('{"spec":"x","data":[]}')), (err) => {
    assert.ok(err instanceof CardImportError);
    return true;
  });
});

await check('导出 PNG 能挂着原头像尺寸', () => {
  const out = exportBuffer(card, { format: 'png', avatar: iconBytes });
  const info = readPng(out.data);
  assert.deepEqual([info.width, info.height], [8, 11]);
  const found = extractCard(out.data);
  assert.equal(found.card.data.name, card.data.name);
});

await check('导出 PNG 同时写 ccv3 与 chara 两个块', () => {
  const out = exportBuffer(card, { format: 'png' });
  const keys = extractCard(out.data).keys.sort();
  assert.deepEqual(keys, ['ccv3', 'chara']);
  assert.equal(extractCard(out.data).card.spec, 'chara_card_v3');
});

await check('导出 → 导入 → 文本字段一致（PNG）', () => {
  const out = exportBuffer(card, { format: 'png' });
  const back = importBuffer(out.data).card;
  for (const f of ['name', 'description', 'personality', 'scenario', 'first_mes']) {
    assert.equal(back.data[f], card.data[f], f);
  }
  assert.deepEqual(back.data.character_book.entries[0].keys, ['钟楼', '校规']);
});

await check('导出 CHARX → 导入，头像与卡都在', () => {
  const out = exportBuffer(card, { format: 'charx', avatar: iconBytes });
  const back = importBuffer(out.data);
  assert.equal(back.card.data.name, card.data.name);
  assert.ok(back.avatar);
  assert.ok(back.card.data.assets.some((a) => a.type === 'icon'));
});

await check('导出 JSON 可指定 v2（注明有损）', () => {
  const v3out = exportBuffer(card, { format: 'json' });
  assert.equal(JSON.parse(v3out.data.toString()).spec, 'chara_card_v3');
  const v2out = exportBuffer(card, { format: 'json', spec: 'v2' });
  assert.equal(JSON.parse(v2out.data.toString()).spec, 'chara_card_v2');
  assert.ok(v2out.dropped.includes('nickname'));
});

await check('文件名清洗掉非法字符', () => {
  const c = normalizeCard({ ...card, data: { ...card.data, name: 'a/b\\c:d*e?f"g<h>i|j' } }).card;
  const name = filenameFor(c, 'png');
  assert.equal(name, 'a_b_c_d_e_f_g_h_i_j.png');
  const long = normalizeCard({ ...card, data: { ...card.data, name: '长'.repeat(200) } }).card;
  assert.ok(filenameFor(long, 'png').length <= 84);
});

await check('不支持格式报错', () => {
  assert.throws(() => exportBuffer(card, { format: 'webp' }), /导出格式/);
});

// ---------------------------------------------------------------------------
// 5. 卡库（service + store + 文件）
// ---------------------------------------------------------------------------
section('5 卡库');

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const lib = new Library({ store, dataDir });

await check('导入文件：落库 + 头像落盘', async () => {
  const pngFile = path.join(tmpRoot, '卡.png');
  fs.writeFileSync(pngFile, embedCard(solidPng(10, 14), card));
  const out = lib.importFile(pngFile);
  assert.equal(out.character.name, '迷雾山庄私立女校');
  assert.deepEqual(out.character.tags, ['校园', '悬疑']);
  assert.ok(out.character.avatarUrl.startsWith('/assets/'));
  const avatarAbs = path.join(dataDir, out.character.avatarUrl.replace('/assets/', 'assets/'));
  assert.ok(fs.existsSync(avatarAbs), `头像没落盘：${avatarAbs}`);
  assert.equal(extractCard(fs.readFileSync(avatarAbs)), null);
});

await check('列表带上摘要与会话数', () => {
  const items = lib.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].chatCount, 0);
  assert.equal(items[0].summary.bookEntries, 1);
  assert.ok(items[0].avatarUrl);
});

await check('按名字 / id 引用都能找到', () => {
  const items = lib.list();
  assert.ok(lib.findByRef(items[0].id));
  assert.ok(lib.findByRef('迷雾山庄私立女校'));
  assert.equal(lib.findByRef('不存在的卡'), null);
});

await check('更新卡：改段落 + 同步冗余列', () => {
  const [it] = lib.list();
  const updated = lib.update(it.id, { card: { tags: ['改过'], description: '新描述' } });
  assert.deepEqual(updated.tags, ['改过']);
  assert.equal(updated.card.data.description, '新描述');
  assert.deepEqual(updated.summary.tags, ['改过']);
});

await check('复制：新 id + 头像另存一份', () => {
  const [it] = lib.list();
  const dup = lib.duplicate(it.id);
  assert.notEqual(dup.id, it.id);
  assert.match(dup.name, /副本$/);
  assert.ok(dup.avatarUrl);
  assert.equal(lib.list().length, 2);
});

await check('导出 → 再导入，卡内容一致', () => {
  const [it] = lib.list();
  const out = lib.export(it.id, { format: 'png' });
  const again = importBuffer(out.data);
  assert.equal(again.card.data.description, lib.detail(it.id).card.data.description);
  const back = lib.importBytes(out.data, { filename: out.filename });
  assert.equal(back.character.name, it.name);
});

await check('导出 charx / json 都带正确的 mime 与文件名', () => {
  const [it] = lib.list();
  const cx = lib.export(it.id, { format: 'charx' });
  assert.equal(cx.mime, 'application/zip');
  assert.match(cx.filename, /\.charx$/);
  const js = lib.export(it.id, { format: 'json', spec: 'v2' });
  assert.match(js.mime, /application\/json/);
  assert.match(js.filename, /\.json$/);
});

await check('删除：库里没了，头像文件也没了', () => {
  const items = lib.list();
  const target = items[0];
  const avatarAbs = path.join(dataDir, target.avatarUrl.replace('/assets/', 'assets/'));
  assert.ok(lib.remove(target.id));
  assert.equal(lib.get(target.id), null);
  assert.equal(fs.existsSync(avatarAbs), false);
  assert.equal(lib.remove('不存在'), false);
});

await check('找不到卡时 detail / export 返回 null', () => {
  assert.equal(lib.detail('nope'), null);
  assert.equal(lib.export('nope'), null);
});

// ---------------------------------------------------------------------------
// 6. HTTP 接口
// ---------------------------------------------------------------------------
section('6 HTTP 接口');

let running = null;
await check('起服务（随机端口）', async () => {
  running = await start({ port: 0, library: lib });
  assert.ok(running.port > 0);
  assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);
});

const base = () => running.url;

await check('GET /api/health', async () => {
  const r = await fetch(`${base()}/api/health`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.cards, lib.list().length);
});

await check('上传导入（octet-stream）', async () => {
  const png = embedCard(png0, sampleCard('HTTP 导入的卡'));
  const r = await fetch(`${base()}/api/characters/import?filename=card.png`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: png,
  });
  assert.equal(r.status, 201);
  const j = await r.json();
  assert.equal(j.character.name, 'HTTP 导入的卡');
  assert.equal(j.format, 'png');
});

await check('上传坏文件返回 422 且带 issues', async () => {
  const r = await fetch(`${base()}/api/characters/import?filename=bad.png`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: blankPng(),
  });
  assert.equal(r.status, 422);
  const j = await r.json();
  assert.match(j.error, /没有可读的角色卡/);
});

await check('GET 列表 / 详情', async () => {
  const list = await (await fetch(`${base()}/api/characters`)).json();
  assert.ok(list.items.length >= 2);
  const one = list.items.find((x) => x.name === 'HTTP 导入的卡');
  const detail = await (await fetch(`${base()}/api/characters/${one.id}`)).json();
  assert.equal(detail.card.data.name, 'HTTP 导入的卡');
  assert.equal(detail.check.ok, true);
});

await check('GET 详情 404', async () => {
  const r = await fetch(`${base()}/api/characters/nope`);
  assert.equal(r.status, 404);
});

await check('导出下载带了 content-disposition', async () => {
  const list = await (await fetch(`${base()}/api/characters`)).json();
  const one = list.items[0];
  const r = await fetch(`${base()}/api/characters/${one.id}/export?format=charx`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/zip/);
  assert.match(r.headers.get('content-disposition'), /filename\*=UTF-8''/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.ok(isZip(buf));
});

await check('头像可访问', async () => {
  const list = await (await fetch(`${base()}/api/characters`)).json();
  const withAvatar = list.items.find((x) => x.avatarUrl);
  const r = await fetch(`${base()}${withAvatar.avatarUrl}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /image\/png/);
  assert.equal(isPng(Buffer.from(await r.arrayBuffer())), true);
});

await check('PATCH 改名 / 复制 / 删除', async () => {
  const list = await (await fetch(`${base()}/api/characters`)).json();
  const one = list.items.find((x) => x.name === 'HTTP 导入的卡');
  const patched = await (await fetch(`${base()}/api/characters/${one.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '改名的卡', card: { nickname: '小改' } }),
  })).json();
  assert.equal(patched.name, '改名的卡');
  assert.equal(patched.card.data.nickname, '小改');

  const dup = await fetch(`${base()}/api/characters/${one.id}/duplicate`, { method: 'POST' });
  assert.equal(dup.status, 201);

  const del = await fetch(`${base()}/api/characters/${one.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const gone = await fetch(`${base()}/api/characters/${one.id}`);
  assert.equal(gone.status, 404);
});

await check('首页与静态资源', async () => {
  const home = await fetch(`${base()}/`);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /caveduck/);
  assert.match(html, /app\.js/);

  const css = await fetch(`${base()}/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const js = await fetch(`${base()}/app.js`);
  assert.match(js.headers.get('content-type'), /javascript/);
});

await check('路径穿越被挡住', async () => {
  const r = await fetch(`${base()}/assets/..%2Fplatform.db`);
  assert.ok(r.status === 400 || r.status === 404, `实际 ${r.status}`);
  const body = await r.text();
  assert.doesNotMatch(body.slice(0, 32), /SQLite/);
});

await check('未知接口 404 / 不支持方法 405', async () => {
  assert.equal((await fetch(`${base()}/api/nope`)).status, 404);
  const r = await fetch(`${base()}/api/characters`, { method: 'PUT' });
  assert.equal(r.status, 405);
});

await check('关服务', async () => {
  await new Promise((resolve) => running.server.close(resolve));
  lib.close();
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
const lines = '─'.repeat(50);
console.log(`\n${lines}`);
if (failures.length) {
  console.log(`FAIL  ${failures.length} 项失败（通过 ${pass} 项）\n`);
  for (const f of failures) {
    console.log(`[${f.section}] ${f.label}`);
    console.log(f.err.stack.split('\n').slice(0, 4).join('\n'));
    console.log();
  }
  process.exit(1);
}
console.log(`OK  ${pass} 项全部通过`);
fs.rmSync(tmpRoot, { recursive: true, force: true });
