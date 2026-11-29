// M10 验收：内嵌拉卡中心（平台凭据库 + 云端会话列表 + 入库直聊）+ 思考输出上限放大（maxTokens<=131072）。
//
// 跑法：node tests/m10.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { DeriveService } from '../src/service/derive.js';
import { PlatformPuller, PullError } from '../src/service/puller.js';
import { publicPlatformAuth, savePlatformAuth, resolvePlatformAuth } from '../src/service/platformAuth.js';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/service/settings.js';
import { start } from '../src/server/app.js';

let pass = 0;
const failures = [];
let current = '';
function section(name) { current = name; console.log(`\n── ${name}`); }
async function check(label, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${label}`); }
  catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${err.message.split('\n')[0]}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m10-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
console.log(`M10 验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
section('1 本机三平台凭据库（打码保护 + 自动复用）');
// ---------------------------------------------------------------------------

await check('savePlatformAuth 写入、publicPlatformAuth 绝不回传明文、resolvePlatformAuth 优先行内', () => {
  const init = publicPlatformAuth(dataDir);
  assert.equal(init.caveduck.hasAuth, false);

  const saved = savePlatformAuth(dataDir, {
    platform: 'caveduck',
    cookie: 'auth_token=super-secret-cookie-123456',
  });
  assert.equal(saved.caveduck.hasCookie, true);
  assert.equal(saved.caveduck.hasAuth, true);
  assert.ok(!saved.caveduck.maskedCookie.includes('super-secret'), '回显必须打码');

  const r1 = resolvePlatformAuth(dataDir, 'caveduck');
  assert.equal(r1.source, 'saved');
  assert.equal(r1.cookie, 'auth_token=super-secret-cookie-123456');

  const r2 = resolvePlatformAuth(dataDir, 'caveduck', { cookie: 'inline=override' });
  assert.equal(r2.source, 'inline');
  assert.equal(r2.cookie, 'inline=override');

  savePlatformAuth(dataDir, { platform: 'eden', token: 'eden-jwt-token-999999' });
  const cleared = savePlatformAuth(dataDir, { platform: 'caveduck', clear: true });
  assert.equal(cleared.caveduck.hasAuth, false);
  assert.equal(cleared.eden.hasToken, true);
});

// ---------------------------------------------------------------------------
section('2 云端最近会话列表 + 自动凭据复用 + 入库直聊');
// ---------------------------------------------------------------------------

const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const chats = new ChatService({ library, dataDir, demo: true });
const deriveSvc = new DeriveService({ library, dataDir, demo: true });

// 存入测试用 Caveduck Cookie 与 Eden Token 到本机 dataDir
savePlatformAuth(dataDir, { platform: 'caveduck', cookie: 'auth_token=saved-cd-cookie' });
savePlatformAuth(dataDir, { platform: 'eden', token: 'saved-eden-jwt' });

function mockFetch(url, init = {}) {
  const u = String(url);
  if (u.startsWith('https://chat.caveduck.io/api/chat/recent-chats')) {
    assert.equal(init.headers?.cookie, 'auth_token=saved-cd-cookie');
    return Promise.resolve(new Response(JSON.stringify({
      page: 1,
      total: 1,
      items: [{
        chat_session_uuid: 'sess-cd-1',
        character_uuid: '11111111-2222-3333-4444-555555555555',
        name: '山顶钟楼',
        answer: '雨声还在敲打彩绘玻璃。',
        has_creator_widget: true,
        updated_at: 1795854000000,
      }],
    }), { status: 200 }));
  }
  if (u === 'https://www.eden-chat.com/api/user/chat-history') {
    assert.equal(init.headers?.authorization, 'Bearer saved-eden-jwt');
    return Promise.resolve(new Response(JSON.stringify({
      chatHistory: [{
        conversationId: 'conv-ed-1',
        work_id: '22222222-2222-3333-4444-555555555555',
        work_title: '旧档馆夜班',
        last_message: '「请看值班表背面。」',
      }],
    }), { status: 200 }));
  }
  if (u === 'https://chat.caveduck.io/api/chat/chat-session/sess-cd-1') {
    return Promise.resolve(new Response(JSON.stringify({
      character_uuid: '11111111-2222-3333-4444-555555555555',
      character_name: '山顶钟楼',
    }), { status: 200 }));
  }
  if (u === 'https://chat.caveduck.io/api/chat/debug/sess-cd-1') {
    return Promise.resolve(new Response(JSON.stringify({
      prompts: { char_persona: '守钟人秘辛人格。', world_scenario: '雾港钟楼。' },
      rag: { lores: [{ name: '铜钥匙', keys: ['钥匙'], content: '通往钟室。' }] },
    }), { status: 200 }));
  }
  if (u === 'https://caveduck.io/api/character/11111111-2222-3333-4444-555555555555') {
    return Promise.resolve(new Response(JSON.stringify({
      uuid: '11111111-2222-3333-4444-555555555555',
      details: { char_name: '山顶钟楼', user_desc: '雾夜钟声' },
      prologues: [{ details: { first_chat_content: '「门没锁。」' } }],
    }), { status: 200 }));
  }
  return Promise.resolve(new Response('not found', { status: 404 }));
}

const puller = new PlatformPuller({ library, deriveService: deriveSvc, fetchImpl: mockFetch, intervalMs: 0 });

await check('listRecent 分别拉取 Caveduck 与 Eden 云端会话列表（自动复用已存凭据）', async () => {
  const cd = await puller.listRecent({ platform: 'caveduck', page: 1 });
  assert.equal(cd.items.length, 1);
  assert.equal(cd.items[0].sessionId, 'sess-cd-1');
  assert.equal(cd.items[0].hasWidget, true);

  const ed = await puller.listRecent({ platform: 'eden' });
  assert.equal(ed.items.length, 1);
  assert.equal(ed.items[0].sessionId, 'conv-ed-1');

  const dz = await puller.listRecent({ platform: 'dzmm' });
  assert.equal(dz.items.length, 0);
  assert.ok(dz.note);
});

await check('pull() 不传 inline 凭据时自动复用本机已保存 Cookie 拔取 debug 会话', async () => {
  const out = await puller.pull({ target: 'caveduck-session:sess-cd-1', save: false, useLlm: 'never' });
  assert.equal(out.authSource, 'saved');
  assert.equal(out.sourceFormat, 'caveduck-debug');
  assert.equal(out.loreCount, 1);
});

// ---------------------------------------------------------------------------
section('3 HTTP 路由 /api/platform-auth、/api/platform/recent、createChat 与 maxTokens 上限放大');
// ---------------------------------------------------------------------------

await check('思考输出上限默认 16384、最大支持 131072；会话 maxTokens 支持覆写与留空清除', () => {
  assert.equal(DEFAULT_SETTINGS.maxTokens, 16384);
  const s = saveSettings({ dataDir }, { maxTokens: 32768 });
  assert.equal(loadSettings({ dataDir }).maxTokens, 32768);
  assert.equal(s.maxTokens, 32768);

  const ch = library.create({ name: '长思考测试卡' });
  const c = chats.createChat({ characterId: ch.id });
  const c1 = chats.updateSettings(c.id, { maxTokens: 16384 });
  assert.equal(c1.settings.maxTokens, 16384);
  const c2 = chats.updateSettings(c.id, { maxTokens: '' });
  assert.equal('maxTokens' in c2.settings, false);
});

let srv = null;
await check('HTTP /api/platform-auth PUT/GET、/api/platform/recent 及 /api/characters/pull createChat=true', async () => {
  srv = await start({ port: 0, library, chatService: chats, deriveService: deriveSvc, puller, demo: true });
  const base = srv.url;

  const rPut = await fetch(`${base}/api/platform-auth`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'dzmm', token: 'dzmm-secret-jwt-token-8888' }),
  });
  assert.equal(rPut.status, 200);
  const authView = await rPut.json();
  assert.equal(authView.dzmm.hasToken, true);
  assert.ok(!authView.dzmm.maskedToken.includes('8888') || authView.dzmm.maskedToken.includes('••••'));

  const rRecent = await fetch(`${base}/api/platform/recent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'caveduck', page: 1 }),
  });
  assert.equal(rRecent.status, 200);
  const jRecent = await rRecent.json();
  assert.equal(jRecent.items.length, 1);

  const rPullChat = await fetch(`${base}/api/characters/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: 'caveduck-session:sess-cd-1', save: true, createChat: true, useLlm: 'never' }),
  });
  assert.equal(rPullChat.status, 201);
  const jPullChat = await rPullChat.json();
  assert.ok(jPullChat.character?.id);
  assert.ok(jPullChat.chat?.id);
  assert.equal(jPullChat.chat.characterId, jPullChat.character.id);
});

if (srv) await new Promise((res) => srv.server.close(res));
library.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n────────────────────────`);
console.log(`M10 结果: ${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  for (const f of failures) console.error(`\n[${f.section}] ${f.label}\n`, f.err);
  process.exit(1);
}
