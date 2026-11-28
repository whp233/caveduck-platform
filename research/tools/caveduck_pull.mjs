#!/usr/bin/env node
// Caveduck 卡层 / 提示词层原文拉取器（只读、串行、低频）。
//
// 原理：chat.caveduck.io 的 chat/debug/<chat_session_uuid> 未做管理员校验，
//       登录态下直接返回服务端组装 prompt 时读取的字段原文块。
//
// 用法（PowerShell）：
//   $env:CAVEDUCK_COOKIE = "<浏览器 DevTools 里复制的整条 Cookie>"
//   node research/tools/caveduck_pull.mjs --recent --out ./dump
//   node research/tools/caveduck_pull.mjs --character <characterUuid> --out ./dump
//   node research/tools/caveduck_pull.mjs --session  <chatSessionUuid> --out ./dump
//
// 可选：
//   --interval 30     请求间隔秒数（默认 30，纪律值勿调小）
//   --limit 5         --recent 时最多取几个会话
//   --cookie-file p   从文件读 Cookie（避免命令行留痕）
//
// 环境：Node 18+（需原生 fetch）。不要用 curl：Cloudflare 按 TLS 指纹拦。

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const HOST = 'https://chat.caveduck.io/api';

function parseArgs(argv) {
  const args = { interval: 30, limit: 5 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--recent') args.recent = true;
    else if (a === '--character') args.character = argv[++i];
    else if (a === '--session') args.session = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--interval') args.interval = Number(argv[++i]);
    else if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--cookie-file') args.cookieFile = argv[++i];
    else if (a === '--help') args.help = true;
  }
  return args;
}

function loadCookie(args) {
  if (args.cookieFile) return readFileSync(args.cookieFile, 'utf8').trim();
  const c = process.env.CAVEDUCK_COOKIE;
  if (!c) {
    console.error('[!] 缺 Cookie：设置环境变量 CAVEDUCK_COOKIE，或用 --cookie-file 指向文件。');
    process.exit(2);
  }
  return c.trim();
}

const HEADERS = (cookie) => ({
  // Cookie 里必须有 auth_token（身份）与 cf_clearance（Cloudflare 放行）
  cookie,
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  origin: 'https://caveduck.io',
  referer: 'https://caveduck.io/',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-site',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiGet(path, cookie, { expectBinary = false } = {}) {
  const url = `${HOST}/${path}`;
  const res = await fetch(url, { headers: HEADERS(cookie), redirect: 'manual' });
  const status = res.status;
  let body;
  const text = await res.text();
  try { body = JSON.parse(text); } catch { body = text.slice(0, 4000); }
  const note = status >= 300 && status < 400 ? `重定向到 ${res.headers.get('location')}（Authorization 会被剥离，别跟）` : '';
  return { url, status, ok: res.ok, note, body, bytes: text.length };
}

function save(outDir, name, obj) {
  const p = join(outDir, name);
  writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
  console.log(`    → ${p} (${JSON.stringify(obj).length} B)`);
}

const HELP = `用法见脚本头注释。最小示例：
  set CAVEDUCK_COOKIE=...
  node research/tools/caveduck_pull.mjs --recent --out ./dump`;

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { console.log(HELP); return; }
  if (!args.out) args.out = `./caveduck_dump_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}`;
  mkdirSync(args.out, { recursive: true });

  const cookie = loadCookie(args);
  const hasAuth = /auth_token=/.test(cookie);
  const hasClearance = /cf_clearance=/.test(cookie);
  console.log(`[i] Cookie: auth_token=${hasAuth ? '有' : '缺(!)'} cf_clearance=${hasClearance ? '有' : '缺(可能被 CF 拦)'}`);
  console.log(`[i] 输出目录: ${args.out}`);
  console.log(`[i] 间隔: ${args.interval}s\n`);

  // 1) 收集待处理的 chat_session_uuid
  const sessions = [];
  if (args.session) {
    sessions.push(args.session);
  } else if (args.character) {
    console.log(`[1] GET chat/last-chat-session/${args.character}`);
    const r = await apiGet(`chat/last-chat-session/${args.character}`, cookie);
    save(args.out, 'last_chat_session.json', r);
    const uuid = r.body?.chat_session_uuid ?? r.body?.uuid ?? r.body?.data?.chat_session_uuid;
    if (uuid) sessions.push(uuid);
    else console.log('    [!] 响应里没找到 chat_session_uuid，改用 --recent');
  } else if (args.recent) {
    console.log('[1] GET chat/recent-chats?page=1');
    const r = await apiGet('chat/recent-chats?page=1&pageSize=50&locale=zh-hans', cookie);
    save(args.out, 'recent_chats.json', r);
    for (const it of (r.body?.items ?? []).slice(0, args.limit)) {
      if (it?.chat_session_uuid) sessions.push(it.chat_session_uuid);
    }
  }
  if (!sessions.length) { console.error('[!] 没有可处理的会话 uuid。'); process.exit(1); }
  console.log(`[i] 待处理会话 ${sessions.length} 个\n`);

  // 2) 每个会话依次拉：session 详情 → debug（核心）→ full-prompt / writing-guide（预期 403）
  let i = 0;
  for (const sid of sessions) {
    i++;
    console.log(`[${i}/${sessions.length}] session ${sid}`);
    if (i > 1 || args.session === undefined) await sleep(args.interval * 1000);

    const dump = { chat_session_uuid: sid, fetched_at: new Date().toISOString() };

    const s = await apiGet(`chat/chat-session/${sid}`, cookie);
    console.log(`    chat-session      ${s.status}`);
    dump.chat_session = s;
    await sleep(args.interval * 1000);

    const d = await apiGet(`chat/debug/${sid}`, cookie);
    console.log(`    chat/debug        ${d.status}  ← 卡层原文（prompts.* / rag.*）`);
    dump.debug = d;
    const prompts = d.body?.prompts ?? {};
    const sizes = Object.entries(prompts).map(([k, v]) => `${k}=${String(v ?? '').length}`).join(' ');
    if (sizes) console.log(`      ${sizes}`);
    await sleep(args.interval * 1000);

    const fp = await apiGet(`chat/full-prompt/${sid}`, cookie);
    console.log(`    chat/full-prompt  ${fp.status}${fp.status === 403 ? '  （admin only，预期）' : ''}`);
    dump.full_prompt = fp;
    await sleep(args.interval * 1000);

    const wg = await apiGet(`chat/writing-guide/${sid}`, cookie);
    console.log(`    writing-guide     ${wg.status}${wg.status === 403 ? '  （需 writing guide 权限，预期）' : ''}`);
    dump.writing_guide = wg;

    save(args.out, `session_${sid.slice(0, 8)}.json`, dump);
    console.log();
  }
  console.log('[done] 全部落盘。核心字段在 debug.body.prompts。');
}

main().catch((e) => { console.error('[x]', e?.message ?? e); process.exit(1); });
