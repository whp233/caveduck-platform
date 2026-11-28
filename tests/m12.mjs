// M12 验收：Caveduck 快速抓卡（0 基最近会话 + debug 元信息保留 + 角色链接自动升级
// + chatlogs 一键搬 + 站内搜卡/热门浏览 + asker_desc 推荐玩家人设）。
//
// 跑法：node tests/m12.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { DeriveService } from '../src/service/derive.js';
import { PlatformPuller, PullError } from '../src/service/puller.js';
import { parseChatSource } from '../src/core/derive.js';

let pass = 0;
const failures = [];
let current = '';
function section(name) { current = name; console.log(`\n── ${name}`); }
async function check(label, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${label}`); }
  catch (err) {
    failures.push({ section: current, label, err });
    console.log(`  FAIL  ${label}\n        ${String(err.message).split('\n')[0]}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m12-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
console.log(`M12 验收 · Node ${process.version}`);

const CHAR_A = '11111111-1111-4111-8111-111111111111'; // 有 cookie，可升级
const CHAR_B = '22222222-2222-4222-8222-222222222222'; // 无 cookie，公开卡
const CHAR_C = '33333333-3333-4333-8333-333333333333'; // 升级端点 404
const CHAR_D = '44444444-4444-4444-8444-444444444444'; // 搜索命中
const CHAR_E = '55555555-5555-4555-8555-555555555555'; // 热门 / 新品
const SESS_A = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';
const SESS_B = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb';
const SESS_C = 'cccccccc-0000-4000-8000-cccccccccccc';
const WS_UUID = '99999999-9999-4999-8999-999999999999';

const ASKER_DESC = [
  '姓名: 沈砚',
  '性别: 女',
  '年龄: 26',
  '职业 / 身份: 私立女校的图书管理员',
  '外貌: 及肩黑发，左眼下有一颗小痣',
  '服装: 米色针织开衫与深色长裙',
  '性格: 温和但保持距离，观察力极强',
  '背景 / 经历: 三年前从城里调来，对旧校舍的传闻讳莫如深',
  '习惯 / 偏好: 随身带一支钢笔，紧张时会转笔',
].join('\n');

const calls = { recentUrls: [], lastChat: {}, chatlogs: [], searchUrls: [], searchBody: null, browseUrls: [] };

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function charAPayload() {
  return {
    uuid: CHAR_A,
    name: 'Misty Mountain',
    image: 'https://cdn.example.com/char-a.png',
    world_scenario_uuid: WS_UUID,
    has_creator_widget: true,
    has_dice: true,
    num_expressions: 7,
    tags: ['悬疑', '校园'],
    details: { char_name: 'Misty Mountain', user_desc: '公开短介' },
    details_translated: {
      'zh-hans': { char_name: '迷雾山', user_desc: '<p>山里的女校，走廊尽头没有灯。</p>' },
    },
    prologues: [{
      details: {
        first_chat_content: '「你来晚了，点名已经结束。」',
        creator_widget_template: '时间={{TIME}} | 警觉={{ALERT}}',
        creator_widget_labels: { txt_time: '时刻' },
        creator_widget_entry_labels: { TIME: '当前时刻', ALERT: '警觉度' },
      },
    }],
  };
}

function simpleChar(uuid, name) {
  return {
    uuid,
    name,
    image: `https://cdn.example.com/${uuid.slice(0, 4)}.png`,
    tags: ['测试'],
    details: { char_name: name, user_desc: '公开设定' },
    prologues: [{ details: { first_chat_content: `「${name} 的开场白。」` } }],
  };
}

function mockFetch(url, init = {}) {
  const u = String(url);

  // ---- Caveduck 最近会话 -------------------------------------------------
  if (u.startsWith('https://chat.caveduck.io/api/chat/recent-chats')) {
    calls.recentUrls.push(u);
    assert.equal(init.headers?.cookie, 'auth_token=ok');
    return Promise.resolve(json(200, {
      page: 0,
      total: 2,
      items: [
        {
          chat_session_uuid: SESS_A,
          character_uuid: CHAR_A,
          name: { en: 'Misty Mountain', 'zh-hans': '迷雾山' },
          answer: { en: 'The rain is still on the glass.', 'zh-hans': '雨还在敲打彩绘玻璃。' },
          character_name: { en: 'Misty Mountain', 'zh-hans': '迷雾山' },
          has_creator_widget: true,
          updated_at: 1795854000000,
        },
        {
          chat_session_uuid: SESS_B,
          character_uuid: CHAR_B,
          name: null,
          query: { en: 'Where are you?', 'zh-hans': '你在哪？' },
          character_name: { en: 'North Tower', 'zh-hans': '北塔' },
          has_creator_widget: false,
          updated_at: 1795853000000,
        },
      ],
    }));
  }

  // ---- 链接升级：last-chat-session --------------------------------------
  if (u.startsWith('https://chat.caveduck.io/api/chat/last-chat-session/')) {
    const cid = u.split('/').pop();
    calls.lastChat[cid] = (calls.lastChat[cid] ?? 0) + 1;
    if (cid === CHAR_A) return Promise.resolve(json(200, { chat_session_uuid: SESS_A }));
    if (cid === CHAR_C) return Promise.resolve(new Response('not found', { status: 404 }));
    throw new Error(`unexpected last-chat-session for ${cid}`);
  }

  // ---- 个人会话 session / debug -----------------------------------------
  if (u === `https://chat.caveduck.io/api/chat/chat-session/${SESS_A}`) {
    assert.equal(init.headers?.cookie, 'auth_token=ok');
    return Promise.resolve(json(200, {
      character_uuid: CHAR_A,
      character_name: '迷雾山',
      prologue_id: 'p1',
      params: { selected_lang: 'zh-hans' },
    }));
  }
  if (u === `https://chat.caveduck.io/api/chat/debug/${SESS_A}`) {
    assert.equal(init.headers?.cookie, 'auth_token=ok');
    return Promise.resolve(json(200, {
      prompts: {
        char_persona: '隐藏核心人格设定',
        world_scenario: '山里的女校，走廊尽头没有灯。',
        secrets: '旧校舍的钥匙藏在钟楼夹层。',
      },
      rag: { lores: [{ name: '钟楼', keys: ['钟楼'], content: '整点会多响一声。' }] },
      chat_session: { params: { asker_name: '林深', asker_desc: '姓名: 林深\n性别: 男' } },
      creator_widget_template: 'debug-should-lose',
    }));
  }

  // ---- chatlogs ---------------------------------------------------------
  if (u.startsWith('https://chat.caveduck.io/api/chat/chatlogs/')) {
    const [, sidRaw, queryRaw] = /\/chatlogs\/([^?]+)\?page=(\d+)/.exec(u) ?? [];
    const sid = sidRaw;
    const page = Number(queryRaw ?? 0);
    calls.chatlogs.push({ url: u, sid, page });
    if (sid === SESS_B) return Promise.resolve(new Response('unauthorized', { status: 401 }));
    if (sid === SESS_C) return Promise.resolve(json(418, { error: 'captcha_required' }));
    if (sid !== SESS_A) throw new Error(`unexpected chatlogs session ${sid}`);

    if (page === 0) {
      return Promise.resolve(json(200, {
        total: 4,
        offset: 0,
        page: 0,
        num_per_page: 2,
        chats: [
          {
            id: 2,
            created_at: '2026-11-28T04:00:00.000Z',
            content: { data: {
              query: { en: '', 'zh-hans': '第二问' },
              answer: { en: '', 'zh-hans': '第二答' },
              chat_count: 2,
              creator_widget_value: '{"time":"04:00"}',
            } },
          },
          {
            id: 1,
            created_at: '2026-11-28T03:00:00.000Z',
            content: { data: {
              query: '第一问',
              answer: '第一答',
              chat_count: 1,
              creator_widget_value: { time: '03:00' },
            } },
          },
        ],
      }));
    }
    if (page === 1) {
      return Promise.resolve(json(200, {
        total: 4,
        offset: 2,
        page: 1,
        num_per_page: 2,
        chats: [
          {
            id: 4,
            created_at: '2026-11-28T06:00:00.000Z',
            content: { data: {
              query: { en: 'Q4', 'zh-hans': '第四问' },
              answer: { en: 'A4', 'zh-hans': '第四答' },
              chat_count: 4,
              creator_widget_value: '{not-json',
              inline_long_term_memory: '长期四号',
              inline_short_term_memory: '短期四号',
              inline_scene_context: { location: '钟楼' },
              model: 'muse-spark',
              imagePath: 'imgs/turn-4.png',
            } },
          },
          {
            id: 3,
            created_at: '2026-11-28T05:00:00.000Z',
            content: { data: {
              query: { en: 'Q3', 'zh-hans': '第三问' },
              answer: { en: 'A3', 'zh-hans': '第三答' },
              chat_count: 3,
              creator_widget_value: '{"time":"05:00"}',
            } },
          },
        ],
      }));
    }
    return Promise.resolve(json(200, { total: 4, page, chats: [] }));
  }

  // ---- 公开角色卡 -------------------------------------------------------
  if (u === `https://caveduck.io/api/character/${CHAR_A}`) return Promise.resolve(json(200, charAPayload()));
  if (u === `https://caveduck.io/api/character/${CHAR_B}`) return Promise.resolve(json(200, simpleChar(CHAR_B, '北塔')));
  if (u === `https://caveduck.io/api/character/${CHAR_C}`) return Promise.resolve(json(200, simpleChar(CHAR_C, '西楼')));

  // ---- 站内搜卡 ---------------------------------------------------------
  if (u.startsWith('https://caveduck.io/api/character/search')) {
    calls.searchUrls.push(u);
    calls.searchBody = JSON.parse(String(init.body ?? '{}'));
    return Promise.resolve(json(200, {
      hits: [
        {
          uuid: CHAR_D,
          name: 'Tower Keeper',
          details_translated: { 'zh-hans': { char_name: '钟楼守夜人' } },
          image: 'https://cdn.example.com/char-d.png',
          tags: ['悬疑', '现代'],
          is_nsfw: 0,
          messages: 320,
        },
        {
          uuid: CHAR_E,
          name: { en: 'Mist', 'zh-hans': '迷雾' },
          image_media: { files: [{ name: 'standard', url: 'https://cdn.example.com/char-e.webp' }] },
          tags: [],
          is_nsfw: 1,
          chats: 12,
        },
      ],
      page: 0,
      nbPages: 2,
      nbHits: 28,
      hitsPerPage: 24,
      query: '钟楼',
    }));
  }

  // ---- 热门 / 新品 ------------------------------------------------------
  if (u.startsWith('https://caveduck.io/api/character/public')) {
    calls.browseUrls.push(u);
    return Promise.resolve(json(200, {
      items: [{
        uuid: CHAR_E,
        name: { en: 'Mist', 'zh-hans': '迷雾' },
        image: 'https://cdn.example.com/char-e.webp',
        tags: ['悬疑'],
        is_nsfw: 1,
        messages: 88,
      }],
      meta: { total: 120, currentPage: 1, has_next: true },
    }));
  }
  if (u === 'https://caveduck.io/api/character/recently-released') {
    calls.browseUrls.push(u);
    return Promise.resolve(json(200, {
      items: [{
        uuid: CHAR_D,
        name: 'Tower Keeper',
        details_translated: { 'zh-hans': { char_name: '钟楼守夜人' } },
        image: 'https://cdn.example.com/char-d.png',
        tags: ['新品'],
        is_nsfw: 0,
        messages: 5,
      }],
      hasNext: true,
      nextCursor: null,
      nextUntil: 1795745251000,
    }));
  }

  throw new Error(`mockFetch 未覆盖的 URL：${u}`);
}

const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const deriveSvc = new DeriveService({ library, dataDir, demo: true });
const puller = new PlatformPuller({ library, deriveService: deriveSvc, fetchImpl: mockFetch, intervalMs: 0 });

// ---------------------------------------------------------------------------
section('1 最近会话：page=0 请求 + 多语言取值（绝不出现 [object Object]）');
// ---------------------------------------------------------------------------

await check('listRecent 默认 page=0、0 基分页、page 原样回传、name/answer/character_name 走多语言取值', async () => {
  const out = await puller.listRecent({ platform: 'caveduck', cookie: 'auth_token=ok' });
  assert.equal(calls.recentUrls.length, 1);
  assert.equal(calls.recentUrls[0], 'https://chat.caveduck.io/api/chat/recent-chats?page=0');
  assert.equal(out.page, 0);
  assert.equal(out.total, 2);
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].title, '迷雾山');
  assert.equal(out.items[0].preview, '雨还在敲打彩绘玻璃。');
  assert.equal(out.items[1].title, '北塔');
  assert.equal(out.items[1].preview, '你在哪？');
  for (const it of out.items) {
    assert.ok(!String(it.title).includes('[object Object]'));
    assert.ok(!String(it.preview).includes('[object Object]'));
  }
});

// ---------------------------------------------------------------------------
section('2 _pullCaveduckSession：保留 widget / 骰子 / 表情 / 世界 UUID / 玩家参数');
// ---------------------------------------------------------------------------

await check('debug 拉取合并公开卡元信息且 chat_session.params.asker_* 原样保留', async () => {
  const pulled = await puller._pullCaveduckSession(SESS_A, { cookie: 'auth_token=ok' });
  assert.equal(pulled.sourceFormat, 'caveduck-debug');
  const p = pulled.payload;

  assert.equal(p.creator_widget_template, '时间={{TIME}} | 警觉={{ALERT}}');
  assert.deepEqual(p.creator_widget_labels, { txt_time: '时刻' });
  assert.deepEqual(p.creator_widget_entry_labels, { TIME: '当前时刻', ALERT: '警觉度' });
  assert.equal(p.world_scenario_uuid, WS_UUID);
  assert.equal(p.has_dice, true);
  assert.equal(p.num_expressions, 7);

  // 公开卡没有的 asker_* 从 debug 的 chat_session 补；已有参数不被覆盖
  assert.equal(p.chat_session.params.selected_lang, 'zh-hans');
  assert.equal(p.chat_session.params.asker_name, '林深');
  assert.equal(p.chat_session.params.asker_desc, '姓名: 林深\n性别: 男');

  // 原有 debug 主体不受影响
  assert.equal(p.prompts.char_persona, '隐藏核心人格设定');
  assert.equal(p.rag.lores.length, 1);
  assert.equal(p.character.name, '迷雾山');
});

// ---------------------------------------------------------------------------
section('3 角色链接自动升级：有 cookie 走 debug，无 cookie / 404 静默回退公开卡');
// ---------------------------------------------------------------------------

await check('有 cookie 时自动升级为 last-chat-session 对应会话并标记 autoUpgraded', async () => {
  const out = await puller.pull({
    target: `https://caveduck.io/zh-hans/characters/${CHAR_A}`,
    cookie: 'auth_token=ok',
    save: false,
    useLlm: 'never',
  });
  assert.equal(calls.lastChat[CHAR_A], 1);
  assert.equal(out.autoUpgraded, true);
  assert.equal(out.sessionId, SESS_A);
  assert.equal(out.sourceFormat, 'caveduck-debug');
  assert.equal(out.loreCount, 1);
});

await check('无 cookie 时不请求升级端点，走公开卡 autoUpgraded=false', async () => {
  const out = await puller.pull({
    target: `https://caveduck.io/zh-hans/characters/${CHAR_B}`,
    save: false,
    useLlm: 'never',
  });
  assert.equal(calls.lastChat[CHAR_B], undefined);
  assert.equal(out.autoUpgraded, false);
  assert.equal(out.sourceFormat, 'caveduck-public');
  assert.equal(out.card.data.name, '北塔');
});

await check('升级端点 404 时静默回退公开卡，不抛错', async () => {
  const out = await puller.pull({
    target: `https://caveduck.io/zh-hans/characters/${CHAR_C}`,
    cookie: 'auth_token=ok',
    save: false,
    useLlm: 'never',
  });
  assert.equal(calls.lastChat[CHAR_C], 1);
  assert.equal(out.autoUpgraded, false);
  assert.equal(out.sourceFormat, 'caveduck-public');
  assert.equal(out.card.data.name, '西楼');
});

// ---------------------------------------------------------------------------
section('4 一键搬 chatlogs：两页合并 / chat_count 排序 / widget 字符串 / 401 / 418');
// ---------------------------------------------------------------------------

await check('pullChatlogs 合并两页、按 chat_count 升序、解析 widget 与 latest 快照', async () => {
  const out = await puller.pullChatlogs({ sessionId: SESS_A, cookie: 'auth_token=ok' });
  assert.equal(out.sessionId, SESS_A);
  assert.equal(out.total, 4);
  assert.equal(out.pages, 2);
  assert.deepEqual(out.turns.map((t) => t.id), [1, 2, 3, 4]);

  const first = out.turns[0];
  assert.equal(first.user, '第一问');
  assert.equal(first.assistant, '第一答');
  assert.deepEqual(first.widgetValue, { time: '03:00' });

  const second = out.turns[1];
  assert.equal(second.user, '第二问');
  assert.equal(second.assistant, '第二答');
  assert.deepEqual(second.widgetValue, { time: '04:00' });

  const fourth = out.turns[3];
  assert.equal(fourth.user, '第四问');
  assert.equal(fourth.widgetValue, null, '非法 JSON 字符串应被忽略');
  assert.equal(fourth.longTermMemory, '长期四号');
  assert.equal(fourth.shortTermMemory, '短期四号');
  assert.equal(fourth.model, 'muse-spark');
  assert.equal(fourth.imagePath, 'imgs/turn-4.png');

  assert.equal(out.latest.state, null);
  assert.equal(out.latest.longTermMemory, '长期四号');
  assert.equal(out.latest.shortTermMemory, '短期四号');
  assert.deepEqual(out.latest.sceneContext, { location: '钟楼' });

  // chatlogs 只该按 0、1 两页顺序请求
  const pagesForSession = calls.chatlogs.filter((c) => c.sid === SESS_A).map((c) => c.page);
  assert.deepEqual(pagesForSession, [0, 1]);
});

await check('pullChatlogs 401 → PullError(auth_required)；418 → captcha_required', async () => {
  await assert.rejects(
    () => puller.pullChatlogs({ sessionId: SESS_B, cookie: 'auth_token=ok' }),
    (e) => e instanceof PullError && e.status === 401 && e.code === 'auth_required',
  );
  await assert.rejects(
    () => puller.pullChatlogs({ sessionId: SESS_C, cookie: 'auth_token=ok' }),
    (e) => e instanceof PullError && e.code === 'captcha_required',
  );
});

// ---------------------------------------------------------------------------
section('5 站内搜卡 / 热门浏览（统一形状 items/page/total/hasMore）');
// ---------------------------------------------------------------------------

await check('searchCards 命中映射：中文名、图片、标签、NSFW、chatCount', async () => {
  const out = await puller.searchCards({ q: '钟楼', page: 1, pageSize: 24, nsfw: false });
  assert.equal(calls.searchUrls.length, 1);
  assert.equal(
    calls.searchUrls[0],
    'https://caveduck.io/api/character/search?page=1&numPerPage=24&locale=zh-hans',
  );
  assert.deepEqual(calls.searchBody, { showNsfw: false, showGlobalCharacters: true, query: '钟楼' });

  assert.equal(out.page, 1);
  assert.equal(out.total, 28);
  assert.equal(out.hasMore, true);
  assert.equal(out.items.length, 2);

  assert.deepEqual(out.items[0], {
    characterId: CHAR_D,
    name: '钟楼守夜人',
    image: 'https://cdn.example.com/char-d.png',
    tags: ['悬疑', '现代'],
    nsfw: false,
    chatCount: 320,
  });
  assert.equal(out.items[1].name, '迷雾');
  assert.equal(out.items[1].image, 'https://cdn.example.com/char-e.webp');
  assert.equal(out.items[1].nsfw, true);
  assert.equal(out.items[1].chatCount, 12);
});

await check('searchCards 空 q 退化为 browseCards(popular)；browseCards 兼容 items/meta 与裸数组', async () => {
  const searchesBefore = calls.searchUrls.length;
  const out = await puller.searchCards({ q: '   ', page: 1, pageSize: 24 });
  assert.equal(calls.searchUrls.length, searchesBefore, '空 q 不应再请求搜索接口');
  assert.equal(
    calls.browseUrls.at(-1),
    'https://caveduck.io/api/character/public?view=popular&page=1&numPerPage=24&locale=zh-hans',
  );
  assert.equal(out.page, 1);
  assert.equal(out.total, 120);
  assert.equal(out.hasMore, true);
  assert.equal(out.items[0].characterId, CHAR_E);
  assert.equal(out.items[0].name, '迷雾');

  const fresh = await puller.browseCards({ view: 'new' });
  assert.equal(calls.browseUrls.at(-1), 'https://caveduck.io/api/character/recently-released');
  assert.equal(fresh.page, 1);
  assert.equal(fresh.total, 1);
  assert.equal(fresh.hasMore, true);
  assert.equal(fresh.items[0].name, '钟楼守夜人');
});

// ---------------------------------------------------------------------------
section('6 parseCaveduckDebug：asker_desc → suggestedPersona（缺失字段空串不抛错）');
// ---------------------------------------------------------------------------

await check('按中文前缀提取姓名/描述/外貌/性格/背景/习惯', () => {
  const parsed = parseChatSource({
    chat_session: {
      character_name: '迷雾山',
      params: { asker_name: '备用名', asker_desc: ASKER_DESC },
    },
  }, { format: 'caveduck-debug' });

  assert.deepEqual(parsed.suggestedPersona, {
    name: '沈砚',
    description: '性别：女；年龄：26；职业/身份：私立女校的图书管理员',
    appearance: '及肩黑发，左眼下有一颗小痣\n米色针织开衫与深色长裙',
    personality: '温和但保持距离，观察力极强',
    origin: '三年前从城里调来，对旧校舍的传闻讳莫如深',
    note: '随身带一支钢笔，紧张时会转笔',
  });
  // 原有字段不受影响
  assert.equal(parsed.sourceFormat, 'caveduck-debug');
  assert.equal(parsed.nameHint, '迷雾山');
});

await check('缺 asker_desc 时 suggestedPersona 各字段为空串，name 回退 asker_name', () => {
  const parsed = parseChatSource({
    chat_session: { character_name: '无名会话', params: { asker_name: '无名旅人' } },
  }, { format: 'caveduck-debug' });

  assert.deepEqual(parsed.suggestedPersona, {
    name: '无名旅人',
    description: '',
    appearance: '',
    personality: '',
    origin: '',
    note: '',
  });

  const none = parseChatSource({ chat_session: { character_name: '空会话' } }, { format: 'caveduck-debug' });
  assert.equal(none.suggestedPersona.name, '');
  assert.equal(none.suggestedPersona.description, '');
});

library.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n────────────────────────`);
console.log(`M12 结果: ${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  for (const f of failures) console.error(`\n[${f.section}] ${f.label}\n`, f.err);
  process.exitCode = 1;
}
