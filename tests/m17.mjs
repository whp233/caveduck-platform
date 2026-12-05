// M17 验收：Caveduck 原生轮播画廊、CDN URL 归一、960x/1920x 静态 standard 区分、
// HTML srcset/data-src/image-set 提取、相册 API 分页抓取、瞬态重试与 HTML 错误页拦截。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { openLibrary } from '../src/service/library.js';
import { PlatformPuller } from '../src/service/puller.js';
import { createServer } from '../src/server/app.js';
import {
  normalizeCaveduckMediaUrl, pickMediaFiles, extractCaveduckMedia,
  extractHtmlImageUrls, rewriteHtmlImageUrls, normalizeCaveduckAlbum,
  mediaDownloadPlan, applyMediaDownloads,
} from '../src/core/mediaAssets.js';
import {
  buildCardGallery, buildGalleryStats, pickGalleryDisplay,
  wrapIndex, adjacentIndices,
} from '../src/core/gallery.js';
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m17-'));
const TINY_PNG = blankPng();
const TINY_WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00');

// ---------------------------------------------------------------------------
section('1 CDN 归一、静态 standard / 1920x / enlargement 与 HTML 提取');
// ---------------------------------------------------------------------------

await check('normalizeCaveduckMediaUrl 归一 i.cvdk.io、https 与 /cdn-cgi/image/', () => {
  assert.equal(
    normalizeCaveduckMediaUrl('http://i.cvdk.io/cdn-cgi/image/format=auto,width=768/charim/abc'),
    'https://cdn.caveduck.io/charim/abc',
  );
  assert.equal(
    normalizeCaveduckMediaUrl('https://cdn.caveduck.io/cdn-cgi/image/f=auto,w=500,dpr=2/https://i.cvdk.io/charim-1920x/xyz?v=1&amp;q=90'),
    'https://cdn.caveduck.io/charim-1920x/xyz?v=1&q=90',
  );
  assert.equal(
    normalizeCaveduckMediaUrl('http://127.0.0.1:8787/local.png'),
    'http://127.0.0.1:8787/local.png',
  );
});

await check('pickMediaFiles 正确区分静态 image/webp standard 与 1920x / enlargement', () => {
  const staticCover = pickMediaFiles(
    [
      { name: 'standard', url: 'http://i.cvdk.io/charim-standard/s1', mimetype: 'image/webp', width: 640, height: 935 },
      { name: '160x160', url: 'https://cdn.caveduck.io/charim-160x160/s1', mimetype: 'image/webp', width: 160, height: 160 },
      { name: '1920x', url: 'https://cdn.caveduck.io/charim-1920x/s1', mimetype: 'image/webp', width: 832, height: 1216 },
    ],
    { name: '960x', url: 'https://cdn.caveduck.io/charim-960x/s1', mimetype: 'image/webp', width: 960, height: 1403 },
  );
  assert.equal(staticCover.video, null);
  assert.equal(staticCover.standard?.url, 'https://cdn.caveduck.io/charim-standard/s1');
  assert.equal(staticCover.large?.url, 'https://cdn.caveduck.io/charim-1920x/s1');
  assert.equal(staticCover.enlargement?.url, 'https://cdn.caveduck.io/charim-960x/s1');

  const videoCover = pickMediaFiles(
    [{ name: 'standard', url: 'https://cdn.caveduck.io/charim-standard/v1', mimetype: 'video/mp4', width: 640, height: 936, duration: 4 }],
    { name: '960x', url: 'https://cdn.caveduck.io/charim-960x/v1', mimetype: 'image/webp', width: 960, height: 1400 },
  );
  assert.equal(videoCover.video?.url, 'https://cdn.caveduck.io/charim-standard/v1');
  assert.equal(videoCover.enlargement, null);
});

await check('extractHtmlImageUrls / rewriteHtmlImageUrls 覆盖 srcset、data-src、image-set 与 &amp;', () => {
  const html = `
    <picture>
      <source srcset="https://x.test/a1.webp 1x, https://x.test/a2.webp 2x">
      <img data-src="https://x.test/lazy.png?a=1&amp;b=2" src="/local.png">
    </picture>
    <div style="background-image:image-set('https://x.test/bg1.png' 1x, 'https://x.test/bg2.png' 2x)"></div>
  `;
  const urls = extractHtmlImageUrls(html);
  assert.deepEqual(urls, [
    'https://x.test/lazy.png?a=1&b=2',
    'https://x.test/a1.webp',
    'https://x.test/a2.webp',
    'https://x.test/bg1.png',
    'https://x.test/bg2.png',
  ]);
  const rewritten = rewriteHtmlImageUrls(html, {
    'https://x.test/lazy.png?a=1&b=2': '/assets/chars/1/inline-1.png',
    'https://x.test/a2.webp': '/assets/chars/1/inline-2.webp',
  });
  assert.ok(rewritten.includes('data-src="/assets/chars/1/inline-1.png"'));
  assert.ok(rewritten.includes('/assets/chars/1/inline-2.webp 2x'));
});

await check('normalizeCaveduckAlbum 去重、标注锁定状态并透传 cost/enlargement', () => {
  const items = normalizeCaveduckAlbum({
    items: [
      {
        mediaId: 'm1',
        name: '封面',
        isRepresentative: true,
        watched: true,
        media: {
          files: [{ name: 'standard', url: 'https://cdn.caveduck.io/charim-standard/m1', mimetype: 'image/webp', width: 640, height: 935 }],
          enlargement: { name: '960x', url: 'https://cdn.caveduck.io/charim-960x/m1', mimetype: 'image/webp', width: 960, height: 1403 },
        },
      },
      { mediaId: 'm1', name: '重复', watched: true, url: 'https://cdn.caveduck.io/charim/dup' },
      { mediaId: 'm2', name: '隐藏图', watched: false, cost: 30, isRestricted: false, url: 'https://cdn.caveduck.io/charim/locked' },
    ],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].enlargement?.url, 'https://cdn.caveduck.io/charim-960x/m1');
  assert.equal(items[1].watched, false);
  assert.equal(items[1].cost, 30);
});

// ---------------------------------------------------------------------------
section('2 gallery.js 纯函数与合并去重');
// ---------------------------------------------------------------------------

await check('wrapIndex 与 adjacentIndices 边界行为正确', () => {
  assert.equal(wrapIndex(0, 0, 1), -1);
  assert.equal(wrapIndex(0, 4, -1), 3);
  assert.equal(wrapIndex(3, 4, 1), 0);
  assert.deepEqual(adjacentIndices(0, 1), []);
  assert.deepEqual(adjacentIndices(0, 2), [1]);
  assert.deepEqual(adjacentIndices(2, 5), [1, 3]);
});

await check('buildCardGallery 合并封面、相册、表情、场景图与开场插图并按 URL 去重', () => {
  const raw = {
    image: 'https://cdn.caveduck.io/charim/cover',
    image_media: {
      files: [
        { name: 'standard', url: 'https://cdn.caveduck.io/charim-standard/cover', mimetype: 'image/webp', width: 640, height: 960 },
        { name: '1920x', url: 'https://cdn.caveduck.io/charim-1920x/cover', mimetype: 'image/webp', width: 1080, height: 1620 },
      ],
    },
    details: {
      user_desc: '<img src="https://cdn.caveduck.io/charim/inline1">',
      expressions: [
        { imageName: 'main', imagePath: 'https://cdn.caveduck.io/charim/cover', media: { files: [] } },
        { imageName: 'happy', imagePath: 'https://cdn.caveduck.io/charim/happy', isRestricted: true, media: { files: [] } },
      ],
    },
    prologues: [{ uuid: 'p1', title_image_url: 'https://cdn.caveduck.io/charim/prologue1' }],
  };
  const media = extractCaveduckMedia(raw);
  media.album = normalizeCaveduckAlbum({
    items: [
      { mediaId: 'a1', name: '相册封面', isRepresentative: true, watched: true, url: 'https://cdn.caveduck.io/charim-1920x/cover' },
      { mediaId: 'a2', name: '夜景快照', type: 'snapshot', watched: true, url: 'https://cdn.caveduck.io/charim/snap1' },
      { mediaId: 'a3', name: '锁定图', watched: false, cost: 50, url: 'https://cdn.caveduck.io/charim/lock1' },
    ],
  });

  const card = {
    data: {
      extensions: {
        caveduck: {
          media,
          sceneMedia: [
            { tag: 'sunset', caption: '夕阳', url: 'https://cdn.caveduck.io/charim/snap1' },
            { tag: 'beach', caption: '海滩', url: '/assets/chars/1/beach.png' },
          ],
        },
      },
    },
  };

  const full = buildCardGallery(card);
  // cover(合并了 a1 与 main), a2(合并了 sunset), a3(locked), happy(restricted), beach, prologue1, inline1 = 7 项
  assert.equal(full.length, 7);
  assert.equal(full[0].mediaId, 'a1');
  assert.ok(full[0].srcset.includes('640w') && full[0].srcset.includes('1080w'));
  const stats = buildGalleryStats(full);
  assert.deepEqual(stats, { total: 7, unlocked: 5, locked: 2, restricted: 1, videos: 0, expressions: 1 });

  const unlockedOnly = buildCardGallery(card, { includeLocked: false });
  assert.equal(unlockedOnly.length, 5);
  const display = pickGalleryDisplay(full[0], { preferLarge: true });
  assert.equal(display.type, 'image');
  assert.equal(display.src, 'https://cdn.caveduck.io/charim-1920x/cover');
});

// ---------------------------------------------------------------------------
section('3 Puller 相册抓取、401 降级、503 重试与 HTML 误响应拦截 + HTTP API');
// ---------------------------------------------------------------------------

let transientCount = 0;
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  if (p === '/api/character/11111111-1111-1111-1111-111111111111') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      uuid: '11111111-1111-1111-1111-111111111111',
      name: '画廊测试鸭',
      image: `${BASE}/cdn/cover.png`,
      image_media: {
        files: [
          { name: 'standard', url: `${BASE}/cdn/cover-std.webp`, mimetype: 'image/webp', width: 640, height: 960 },
          { name: '1920x', url: `${BASE}/cdn/cover-1920.webp`, mimetype: 'image/webp', width: 1080, height: 1620 },
        ],
        enlargement: { name: '960x', url: `${BASE}/cdn/cover-960.webp`, mimetype: 'image/webp', width: 960, height: 1440 },
      },
      details: {
        char_name: '画廊测试鸭',
        short_description: '测试多图画廊',
        user_desc: `<img data-src="${BASE}/cdn/inline-retry.png">`,
        expressions: [
          { imageName: 'happy', imagePath: `${BASE}/cdn/expr-happy.png`, isRevealed: true, media: { files: [] } },
          { imageName: 'broken', imagePath: `${BASE}/cdn/bad-html.png`, isRevealed: true, media: { files: [] } },
        ],
      },
      prologues: [{ uuid: 'p1', details: { first_chat_content: '你好' } }],
    }));
    return;
  }
  if (p === '/api/chat/last-chat-session/11111111-1111-1111-1111-111111111111') {
    res.writeHead(404); res.end('{}'); return;
  }
  if (p === '/api/album/character/11111111-1111-1111-1111-111111111111') {
    const cookie = req.headers.cookie || '';
    if (!cookie.includes('good=1')) { res.writeHead(401); res.end('unauthorized'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      total_pages: 2,
      items: [{ mediaId: 'al-1', name: '相册第一页', watched: true, url: `${BASE}/cdn/album-1.png` }],
    }));
    return;
  }
  if (p === '/api/album/character/11111111-1111-1111-1111-111111111111/expressions') {
    const page = Number(u.searchParams.get('page') || 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      total_pages: 2,
      items: page === 1
        ? [{ mediaId: 'al-2', name: '相册第二页', watched: true, url: `${BASE}/cdn/album-2.png` }]
        : [],
    }));
    return;
  }
  if (p === '/cdn/inline-retry.png') {
    transientCount++;
    if (transientCount === 1) { res.writeHead(503); res.end('busy'); return; }
    res.writeHead(200, { 'content-type': 'image/png' }); res.end(TINY_PNG); return;
  }
  if (p === '/cdn/bad-html.png') {
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>error page</html>'); return;
  }
  if (p.endsWith('.webp')) {
    res.writeHead(200, { 'content-type': 'image/webp' }); res.end(TINY_WEBP); return;
  }
  if (p.endsWith('.png')) {
    res.writeHead(200, { 'content-type': 'image/png' }); res.end(TINY_PNG); return;
  }
  res.writeHead(404); res.end('not found');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${srv.address().port}`;

const rewriteFetch = (url, opts) => {
  const s = String(url);
  const rewritten = s
    .replace(/^https:\/\/(?:caveduck\.io|chat\.caveduck\.io)\//, `${BASE}/`);
  return fetch(rewritten, opts);
};

const lib = openLibrary({ dataDir: path.join(tmpRoot, 'data') });
const puller = new PlatformPuller({ library: lib, fetchImpl: rewriteFetch, intervalMs: 0 });
let pulledCharId = '';

await check('无 Cookie / 401 时相册静默跳过，503 重试成功，text/html 错误页被拦截', async () => {
  transientCount = 0;
  const out = await puller.pull({
    target: 'caveduck:11111111-1111-1111-1111-111111111111',
    save: true,
    useLlm: 'never',
    retryDelayMs: 0,
  });
  assert.ok(out.character?.id);
  assert.equal(out.mediaSummary?.albumCount ?? 0, 0);
  assert.equal(out.mediaSummary?.failed, 1); // bad-html.png 被拦截记失败
  assert.equal(transientCount, 2);           // inline-retry.png 首次 503 后重试成功
  const d = lib.detail(out.character.id);
  assert.ok(d.sourceHtml.user_desc.includes('/assets/chars/'));
});

await check('带 Cookie 时分页抓取全部相册项并入库落盘 + /api/characters/:id/gallery 可查', async () => {
  const out = await puller.pull({
    target: 'https://caveduck.io/zh-hans/characters/11111111-1111-1111-1111-111111111111',
    cookie: 'good=1',
    save: true,
    useLlm: 'never',
    retryDelayMs: 0,
  });
  pulledCharId = out.character.id;
  assert.equal(out.mediaSummary.albumCount, 2);
  const d = lib.detail(pulledCharId);
  assert.ok(d.media.album.length === 2);
  assert.ok(d.media.album[0].static.localUrl.startsWith('/assets/chars/'));
  assert.ok(d.media.album[1].static.localUrl.startsWith('/assets/chars/'));
  assert.ok(d.gallery.length >= 4);

  // 验证 /api/characters/:id/gallery 接口
  const app = createServer({ library: lib, demo: true });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const appBase = `http://127.0.0.1:${app.address().port}`;
    const res = await fetch(`${appBase}/api/characters/${encodeURIComponent(pulledCharId)}/gallery`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.id, pulledCharId);
    assert.ok(Array.isArray(json.items) && json.items.length >= 4);
    assert.ok(json.stats.total === json.items.length);

    const notFound = await fetch(`${appBase}/api/characters/no-such-id/gallery`);
    assert.equal(notFound.status, 404);
  } finally {
    await new Promise((resolve) => { app.close(() => resolve()); app.closeAllConnections?.(); });
  }
});

lib.close();
await new Promise((resolve) => { srv.close(() => resolve()); srv.closeAllConnections?.(); });
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }

console.log('\n──────────────────────────────────────────────────');
if (failures.length) {
  console.log(`FAIL  ${failures.length} 项失败（通过 ${pass} 项）`);
  for (const f of failures) console.error(`\n[${f.section}] ${f.label}\n${f.err.stack}`);
  process.exit(1);
}
console.log(`OK  ${pass} 项全部通过`);
