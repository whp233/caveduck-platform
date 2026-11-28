// M16 验收：Caveduck「图片嵌套」—— 媒体清单抽取 / 多形态下载落地 / 正文 HTML 图片改写 /
// 表情差分绑定 / CHARX 导出再导入往返。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { openLibrary } from '../src/service/library.js';
import { PlatformPuller } from '../src/service/puller.js';
import {
  extractCaveduckMedia, mediaDownloadPlan, applyMediaDownloads,
  extractHtmlImageUrls, rewriteHtmlImageUrls, extFromMime, expressionKey,
} from '../src/core/mediaAssets.js';
import { extractExpressionMap } from '../src/core/expressions.js';
import { parseChatSource } from '../src/core/derive.js';
import { unpackCharx } from '../src/core/charx.js';
import { blankCard } from '../src/core/card.js';
import { blankPng } from '../src/core/png.js';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m16-'));
const TINY_PNG = blankPng();
const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const TINY_WEBP = Buffer.alloc(64, 0x52);
const TINY_MP4 = Buffer.alloc(96, 0x4d);

// 本地假 CDN：路径 → 内容。记录命中次数，验证「只下载计划内的文件」。
const hits = new Map();
const srv = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  hits.set(p, (hits.get(p) ?? 0) + 1);
  const hit = cdnFiles[p];
  if (!hit) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': hit.type, 'content-length': hit.body.length });
  res.end(hit.body);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${srv.address().port}`;

const cdnFiles = {
  '/charim/abc': { type: 'image/gif', body: TINY_GIF },
  '/charim-standard/abc': { type: 'video/mp4', body: TINY_MP4 },
  '/charim-160x160/abc': { type: 'video/mp4', body: TINY_MP4 },
  '/charim-poster/abc': { type: 'image/webp', body: TINY_WEBP },
  '/expr-main': { type: 'image/gif', body: TINY_GIF },
  '/expr-main-poster': { type: 'image/webp', body: TINY_WEBP },
  '/expr-happy': { type: 'image/gif', body: TINY_GIF },
  '/inline-1': { type: 'image/png', body: TINY_PNG },
  '/prologue-title': { type: 'image/webp', body: TINY_WEBP },
};

const RAW = {
  uuid: '04e63679-af0a-4960-b652-5ae4b0be1361',
  name: '测试角色',
  image: `${BASE}/charim/abc`,
  image_media: {
    hash: 'h1',
    files: [
      { name: 'standard', url: `${BASE}/charim-standard/abc`, mimetype: 'video/mp4', width: 640, height: 936, duration: 4 },
      { name: '160x160', url: `${BASE}/charim-160x160/abc`, mimetype: 'video/mp4', width: 160, height: 160, duration: 4 },
      { name: 'poster', url: `${BASE}/charim-poster/abc`, mimetype: 'image/webp', width: 640, height: 935 },
    ],
  },
  details: {
    char_name: '测试角色',
    short_description: '一句简介',
    user_desc: `<div style="background:#111"><img src="${BASE}/inline-1"><div style="background-image:url('${BASE}/inline-1')"></div></div>`,
    desc: '',
    expressions: [
      {
        isNSFW: false, isPorn: false, imageName: 'main image', imagePath: `${BASE}/expr-main`,
        isRevealed: true, imageNameInternal: 'a smiling girl in snow',
        media: { hash: 'h2', files: [{ name: 'poster', url: `${BASE}/expr-main-poster`, mimetype: 'image/webp', width: 640, height: 935 }] },
      },
      {
        isNSFW: false, isPorn: false, imageName: '开心', imagePath: `${BASE}/expr-happy`,
        isRevealed: true, imageNameInternal: 'laughing', media: { hash: 'h3', files: [] },
      },
    ],
    default_expression: 0,
    imageTagging: { x: [{ id: 'x2', label: '爱丽丝' }], y: [{ id: 'y2', label: '毕业' }], started: true },
  },
  details_translated: { 'zh-hans': { char_name: '测试角色', user_desc: '', short_description: '一句简介' } },
  prologues: [{ uuid: 'p1', title_image_url: `${BASE}/prologue-title`, details: { first_chat_content: '你好' } }],
  tags: ['测试'],
  num_expressions: 2,
  has_creator_widget: false,
};

// ---------------------------------------------------------------------------
section('1 媒体清单纯逻辑');
// ---------------------------------------------------------------------------

await check('extFromMime 覆盖 gif/webp/mp4，jpeg 归一为 jpg', () => {
  assert.equal(extFromMime('image/gif'), 'gif');
  assert.equal(extFromMime('image/webp'), 'webp');
  assert.equal(extFromMime('video/mp4'), 'mp4');
  assert.equal(extFromMime('image/jpeg'), 'jpg');
  assert.equal(extFromMime('', 'https://x/a.png?v=1'), 'png');
  assert.equal(extFromMime('application/octet-stream'), '');
});

await check('expressionKey 别名与 slug 化', () => {
  assert.equal(expressionKey('开心'), 'happy');
  assert.equal(expressionKey('main image'), 'main-image');
  assert.equal(expressionKey('', 3), 'expr-4');
});

await check('HTML 图片抽取：img src 与 CSS url() 去重', () => {
  const html = `<img src="${BASE}/a.png"><div style="background-image:url('${BASE}/b.png')"></div><img src='${BASE}/a.png'><img src="/local.png">`;
  const urls = extractHtmlImageUrls(html);
  assert.deepEqual(urls, [`${BASE}/a.png`, `${BASE}/b.png`]);
});

await check('HTML 图片改写：只替换完整 URL，不误伤前缀相同的长 URL', () => {
  const html = `<img src="${BASE}/a.png"><img src="${BASE}/a.png2">`;
  const out = rewriteHtmlImageUrls(html, { [`${BASE}/a.png`]: '/assets/a.png' });
  assert.ok(out.includes('src="/assets/a.png"'));
  assert.ok(out.includes(`src="${BASE}/a.png2"`));
});

await check('extractCaveduckMedia 抽出封面 4 形态 / 表情 / 内嵌图 / 标签', () => {
  const media = extractCaveduckMedia(RAW);
  assert.equal(media.cover.static.url, `${BASE}/charim/abc`);
  assert.equal(media.cover.video.url, `${BASE}/charim-standard/abc`);
  assert.equal(media.cover.thumb.url, `${BASE}/charim-160x160/abc`);
  assert.equal(media.cover.poster.url, `${BASE}/charim-poster/abc`);
  assert.equal(media.expressions.length, 2);
  assert.equal(media.expressions[0].key, 'main-image');
  assert.equal(media.expressions[0].internal, 'a smiling girl in snow');
  assert.equal(media.expressions[0].poster.url, `${BASE}/expr-main-poster`);
  assert.equal(media.expressions[1].key, 'happy');
  assert.equal(media.inline.length, 1);
  assert.equal(media.inline[0].url, `${BASE}/inline-1`);
  assert.equal(media.prologues[0].titleImage.url, `${BASE}/prologue-title`);
  assert.deepEqual(media.tags.x, [{ id: 'x2', label: '爱丽丝' }]);
});

await check('parseChatSource(caveduck-public)：头像走 poster、media/source_html 入库', () => {
  const parsed = parseChatSource(RAW, { format: 'caveduck-public' });
  assert.equal(parsed.avatarUrl, `${BASE}/charim-poster/abc`);
  assert.equal(parsed.extensions.caveduck.media.cover.video.url, `${BASE}/charim-standard/abc`);
  assert.ok(parsed.extensions.caveduck.source_html.user_desc.includes('inline-1'));
});

await check('mediaDownloadPlan 按开关裁剪视频', () => {
  const media = extractCaveduckMedia(RAW);
  const withVideo = mediaDownloadPlan(media, { includeVideo: true });
  const noVideo = mediaDownloadPlan(media, { includeVideo: false });
  assert.equal(withVideo.length, 9);    // 封面4 + 表情(2 static + 1 poster) + 内嵌1 + 开场图1
  assert.equal(noVideo.length, 8);      // 少掉封面 MP4
  assert.ok(withVideo.filter((x) => x.mimetype).every((x) => x.ext));
});

await check('applyMediaDownloads 生成本地 URL 与情绪映射', () => {
  const media = extractCaveduckMedia(RAW);
  const plan = mediaDownloadPlan(media, { includeVideo: false });
  const downloaded = plan.map((p, i) => ({
    slot: p.slot, kind: p.kind, key: p.key, index: p.index,
    url: p.url, localUrl: `/assets/chars/x/${i}.${p.ext}`, ext: p.ext, mimetype: p.mimetype,
  }));
  const applied = applyMediaDownloads(media, downloaded);
  assert.ok(applied.media.cover.poster.localUrl.startsWith('/assets/chars/x/'));
  assert.equal(Object.keys(applied.expressions).length, 2);
  assert.ok(applied.expressions['main-image'].startsWith('/assets/chars/x/'));
  assert.ok(Object.keys(applied.inlineMap).length === 1);
});

// ---------------------------------------------------------------------------
section('2 入库落盘 + 正文改写 + CHARX 往返');
// ---------------------------------------------------------------------------

const lib = openLibrary({ dataDir: path.join(tmpRoot, 'data') });
const puller = new PlatformPuller({ library: lib, fetchImpl: fetch, intervalMs: 0 });
let createdId = '';

await check('_materializeCaveduckMedia 下载全部文件并改写卡内 URL', async () => {
  const card = blankCard('测试角色');
  card.data.description = '一句简介';
  card.data.extensions = {
    caveduck: {
      media: extractCaveduckMedia(RAW),
      source_html: { user_desc: RAW.details.user_desc },
    },
  };
  const created = lib.create({ name: '测试角色', card });
  createdId = created.id;

  const out = await puller._materializeCaveduckMedia(created, { includeVideo: true });
  assert.equal(out.failed, 0);
  assert.equal(out.downloaded, 9);
  assert.equal(out.expressions, 2);

  const detail = lib.detail(createdId);
  const cover = detail.media.cover;
  assert.ok(cover.video.localUrl.startsWith(`/assets/chars/${createdId}/`));
  assert.ok(fs.existsSync(path.join(lib.dataDir, cover.video.localUrl.replace(/^\/assets\//, 'assets/'))));
  assert.ok(detail.sourceHtml.user_desc.includes(`/assets/chars/${createdId}/inline-1`));
  assert.ok(!detail.sourceHtml.user_desc.includes(`${BASE}/inline-1`));
  assert.equal(detail.expressions['main-image'], cover.poster.localUrl.replace('cover-poster', 'expr-1-main-image-poster'));
});

await check('detail 暴露 media / sourceHtml，extractExpressionMap 从媒体清单取图', () => {
  const detail = lib.detail(createdId);
  assert.ok(detail.media?.expressions?.length === 2);
  const map = extractExpressionMap(detail.card);
  assert.deepEqual(Object.keys(map).sort(), ['happy', 'main-image']);
  assert.ok(map.happy.startsWith('/assets/chars/'));
});

await check('导出 CHARX 带表情资产，再导入能读回表情', async () => {
  const out = lib.export(createdId, { format: 'charx' });
  const pack = unpackCharx(out.data);
  const names = [...pack.files.keys()];
  assert.ok(names.includes('assets/expressions/main-image.webp'));
  assert.ok(names.includes('assets/expressions/happy.gif'));
  assert.ok(pack.card.data.assets.some((a) => a?.type === 'emotion' && a?.name === 'main-image' && a?.uri === 'embeded://assets/expressions/main-image.webp'));

  const back = lib.importBytes(out.data, { filename: 'roundtrip.charx' });
  const map = extractExpressionMap(back.character.card);
  assert.ok(map['main-image']);
  assert.ok(map.happy);
});

await check('视频文件落盘为 mp4 且大小正确', () => {
  const detail = lib.detail(createdId);
  const rel = detail.media.cover.video.localUrl.replace(/^\/assets\//, 'assets/');
  const buf = fs.readFileSync(path.join(lib.dataDir, rel));
  assert.equal(buf.length, TINY_MP4.length);
  assert.ok(detail.media.cover.video.localUrl.endsWith('.mp4'));
});

// ---------------------------------------------------------------------------
section('3 边界：单一失败不拖垮整体 / 非法 URL 跳过');
// ---------------------------------------------------------------------------

await check('部分 404 时其余文件仍落地，failed 计数正确', async () => {
  const raw2 = structuredClone(RAW);
  raw2.image_media.files = raw2.image_media.files.filter((f) => f.name !== 'poster');
  raw2.image = `${BASE}/charim-missing`;
  const media2 = extractCaveduckMedia(raw2);
  const card = blankCard('坏封面角色');
  card.data.extensions = { caveduck: { media: media2 } };
  const created2 = lib.create({ name: '坏封面角色', card });
  const out = await puller._materializeCaveduckMedia(created2, { includeVideo: false });
  assert.equal(out.failed, 1);
  assert.ok(out.downloaded >= 5);
  const detail = lib.detail(created2.id);
  // includeVideo=false 不下封面 MP4，但 160x160 缩略与表情/内嵌图仍应落地
  assert.ok(detail.media.cover.thumb.localUrl);
  assert.ok(detail.expressions['main-image']);
});

await check('同 URL 被多个槽位引用时只下载一次', async () => {
  const rawShare = structuredClone(RAW);
  // Caveduck 的 main image 通常就是封面本身：三个槽位指向同一 URL
  rawShare.details.expressions[0].imagePath = `${BASE}/charim/abc`;
  rawShare.details.expressions[1].imagePath = `${BASE}/charim/abc`;
  const card = blankCard('共享图角色');
  card.data.extensions = { caveduck: { media: extractCaveduckMedia(rawShare) } };
  const created = lib.create({ name: '共享图角色', card });
  hits.clear();
  const out = await puller._materializeCaveduckMedia(created, { includeVideo: false });
  assert.equal(out.failed, 0);
  assert.equal(hits.get('/charim/abc'), 1);
  const detail = lib.detail(created.id);
  assert.ok(detail.media.cover.static.localUrl);
  assert.ok(detail.expressions['main-image']);
});

lib.close();
// 先停止接收新连接，再断开 keep-alive 连接；顺序反了会在 Windows 上触发 libuv 断言
await new Promise((resolve) => {
  srv.close(() => resolve());
  srv.closeAllConnections?.();
});
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }

console.log('\n──────────────────────────────────────────────────');
if (failures.length) {
  console.log(`FAIL  ${failures.length} 项失败（通过 ${pass} 项）`);
  for (const f of failures) console.error(`\n[${f.section}] ${f.label}\n${f.err.stack}`);
  process.exit(1);
}
console.log(`OK  ${pass} 项全部通过`);
