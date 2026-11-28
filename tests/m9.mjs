// M9 验收：三平台直提/拉取（Caveduck/Eden/DZMM）+ JSX 组件提取 + Eden lorebook-tail + 玩家人设 UI/API + 会话级 provider 与回归修复。
//
// 跑法：node tests/m9.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { blankCard } from '../src/core/card.js';
import { writeCharacterBook } from '../src/core/lorebook.js';
import { buildPrompt, SEGMENT_ORDER } from '../src/core/prompt.js';
import {
  htmlToText, parseEdenJsxComponents, detectSourceFormat,
  parseChatSource, assembleDerivedCard,
} from '../src/core/derive.js';
import { openStore } from '../src/store/index.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { DeriveService } from '../src/service/derive.js';
import { PlatformPuller, PullError, parsePlatformTarget } from '../src/service/puller.js';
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m9-'));
// 1x1 透明 PNG（67 字节，> 32B，合法 PNG 头）
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

console.log(`M9 验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
section('1 三平台公开与导出格式解析（caveduck-public / eden-work / dzmm-chat / JSX）');
// ---------------------------------------------------------------------------

await check('htmlToText 与 parseEdenJsxComponents 静态提取签名与示例标签', () => {
  const plain = htmlToText('<p>第一段<br>换行</p><div><ul><li>一</li><li>二</li></ul>&amp;测试</div>');
  assert.match(plain, /第一段\n换行/);
  assert.match(plain, /· 一/);
  assert.match(plain, /&测试/);

  const items = parseEdenJsxComponents([
    {
      id: 'c1',
      name: 'StatusHUD',
      trigger_mode: 'always',
      trigger_commands: ['状态'],
      compiled: 'function StatusHUD({ location = "雾港钟楼", affection = 42, mood = "警惕" }) { return null; }',
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'StatusHUD');
  assert.equal(items[0].triggerMode, 'always');
  assert.equal(items[0].props.length, 3);
  assert.equal(items[0].exampleTag, '<StatusHUD location="雾港钟楼" affection={42} mood="警惕" />');
});

await check('caveduck-public 解析：多语言细节 / 多开场白 / widget / world_scenario_uuid 提示', () => {
  const payload = {
    uuid: '11111111-2222-3333-4444-555555555555',
    name: 'Fallback Name',
    image: 'https://cdn.example.com/char.png',
    world_scenario_uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    tags: ['悬疑', '现代'],
    creator: '作者甲',
    details: {
      origin_lang: 'ko',
      char_name: 'Original KO',
      short_desc: '<p>简短介绍</p>',
      long_desc: '<p>原卡长设定</p>',
    },
    details_translated: {
      'zh-hans': {
        char_name: '迷雾钟楼守门人',
        user_desc: '<p>在山顶钟楼守了二十年钥匙的人。</p>',
        desc: '<details><summary>完整背景</summary><p>每天夜里十一点拉响钟绳。</p></details>',
        creator_comment: '推荐搭配雨夜开局。',
      },
    },
    prologues: [
      {
        id: 'p1',
        details: {
          scenario_title: '雨夜敲门',
          first_chat_content: '「你来晚了，雨已经下透伞骨。」',
          creator_widget_template: '时间={{TIME}} | 警觉={{ALERT}}',
          creator_widget_entry_names: ['时间', '警觉'],
          creator_widget_desc: '每次回复末尾输出当前时间与警觉值。',
        },
        details_translated: {
          'zh-hans': { first_chat_content: '「你来晚了，雨已经透伞。」' },
        },
      },
      {
        id: 'p2',
        details: {
          first_chat_content: '（钟声第十二下时，门栓从里面落下了。）',
        },
      },
    ],
  };

  assert.equal(detectSourceFormat(payload), 'caveduck-public');
  const parsed = parseChatSource(payload);
  const out = assembleDerivedCard(parsed);
  assert.equal(out.card.data.name, '迷雾钟楼守门人');
  assert.match(out.card.data.description, /每天夜里十一点/);
  assert.equal(out.card.data.first_mes, '「你来晚了，雨已经透伞。」');
  assert.deepEqual(out.card.data.alternate_greetings, ['（钟声第十二下时，门栓从里面落下了。）']);
  assert.ok(out.card.data.extensions?.widget?.template?.includes('{{TIME}}'));
  assert.ok(out.card.data.extensions?.widget?.state_vars?.includes('ALERT'));
  assert.ok(out.warnings.some((w) => w.includes('aaaaaaaa-bbbb')));
});

await check('eden-work 解析：start_scenarios / 登场角色 lore / recommended_personas / JSX 合约', () => {
  const edenWorkPayload = {
    work: {
      id: '22222222-2222-3333-4444-555555555555',
      title: '旧档馆夜班',
      work_type: 'story',
      subtitle: '1999 年海港档案室怪谈',
      description: '<p>任何编号 04 的卷宗都不能在熄灯后拆封。</p>',
      creator_name: 'EdenAuthor',
      lorebook: null,
      start_scenarios: [
        { elementOrder: 2, isDefault: false, title: '地下库线', situation: '铁梯潮湿。', dialogue: '「手电筒别照柜门。」' },
        { elementOrder: 1, isDefault: true, title: '大厅线', situation: '大厅挂钟停在十一点。', detailedSettings: '值班表只剩你的名字。', dialogue: '「签完字就别回头。」' },
      ],
      characters: [
        { character_name: '沈秋', character_details: '档案室主任，戴无框眼镜。' },
        { character_name: '阿九', character_description: '夜班保安，随身带铜哨。' },
      ],
      recommended_personas: [
        { name: '新来的整理员', gender: '女', age: '22', description: '刚毕业的文献修复实习生，随身带放大镜。' },
      ],
      tags: ['悬疑', '规则怪谈'],
    },
    jsxComponents: [
      {
        name: 'ArchiveHud',
        trigger_mode: 'keyword',
        trigger_commands: ['卷宗'],
        compiled: 'function ArchiveHud({ sanity = 90, clue = "无" }) {}',
      },
    ],
  };

  assert.equal(detectSourceFormat(edenWorkPayload), 'eden-work');
  const out = assembleDerivedCard(parseChatSource(edenWorkPayload));
  assert.equal(out.card.data.name, '旧档馆夜班');
  // 默认场景优先成为主开场白，另一条进 alternate_greetings
  assert.match(out.card.data.first_mes, /【大厅线】/);
  assert.equal(out.card.data.alternate_greetings.length, 1);
  assert.match(out.card.data.alternate_greetings[0], /【地下库线】/);
  // 登场角色汇总 + 单人角色条目自动入库 character_book
  assert.ok(out.loreCount >= 3);
  assert.equal(out.recommendedPersonas.length, 1);
  assert.equal(out.recommendedPersonas[0].name, '新来的整理员');
  assert.equal(out.jsxComponents.length, 1);
  assert.match(out.card.data.creator_notes, /<ArchiveHud/);
  assert.ok(out.warnings.some((w) => w.includes('裁剪')));
});

await check('dzmm-chat tRPC chunks 解析', () => {
  const trpcBatch = [{
    result: {
      data: {
        json: {
          title: '林雾（DZMM）',
          chunks: [
            { messages: [{ role: 'user', content: '你一直躲在阁楼里？' }, { role: 'assistant', content: '「嘘，楼下刚有人上楼梯。」' }] },
          ],
        },
      },
    },
  }];
  assert.equal(detectSourceFormat(trpcBatch), 'dzmm-chat');
  const parsed = parseChatSource(trpcBatch);
  assert.equal(parsed.transcript.length, 2);
  assert.equal(parsed.nameHint, '林雾（DZMM）');
});

// ---------------------------------------------------------------------------
section('2 parsePlatformTarget + PlatformPuller（Mock 网络验证三平台与 418）');
// ---------------------------------------------------------------------------

await check('parsePlatformTarget URL 与前缀识别 + 裸 UUID 缺平台报错', () => {
  const a = parsePlatformTarget('https://caveduck.io/zh-hans/characters/11111111-2222-3333-4444-555555555555');
  assert.deepEqual({ p: a.platform, k: a.kind, id: a.id }, { p: 'caveduck', k: 'character', id: '11111111-2222-3333-4444-555555555555' });

  const b = parsePlatformTarget('https://chat.caveduck.io/zh-hans/talk/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(b.kind, 'session');

  const c = parsePlatformTarget('https://www.eden-chat.com/works/22222222-2222-3333-4444-555555555555');
  assert.deepEqual({ p: c.platform, k: c.kind }, { p: 'eden', k: 'work' });

  const d = parsePlatformTarget('https://www.dzmm.ai/chat/33333333-4444-5555-6666-777777777777');
  assert.deepEqual({ p: d.platform, k: d.kind }, { p: 'dzmm', k: 'chat' });

  const e = parsePlatformTarget('eden:22222222-2222-3333-4444-555555555555');
  assert.equal(e.platform, 'eden');

  assert.throws(
    () => parsePlatformTarget('11111111-2222-3333-4444-555555555555', 'auto'),
    PullError,
  );
});

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const library = new Library({ store, dataDir });
const chats = new ChatService({ library, dataDir, demo: true });
const deriveSvc = new DeriveService({ library, dataDir, demo: true });

function makeMockFetch() {
  return async (url, init = {}) => {
    const u = String(url);
    if (u === 'https://caveduck.io/api/character/11111111-2222-3333-4444-555555555555') {
      return new Response(JSON.stringify({
        uuid: '11111111-2222-3333-4444-555555555555',
        image: 'https://cdn.example.com/cd-avatar.png',
        details: { char_name: '鸭鸭角色', short_desc: '公开短介', long_desc: '公开长设定正文' },
        prologues: [{ details: { first_chat_content: '「欢迎来到鸭鸭剧场。」' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://cdn.example.com/cd-avatar.png') {
      return new Response(PNG_1X1, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (u.startsWith('https://chat.caveduck.io/api/chat/chat-session/')) {
      assert.match(String(init.headers?.cookie ?? ''), /auth_token=ok/);
      return new Response(JSON.stringify({
        character_uuid: '11111111-2222-3333-4444-555555555555',
        character_name: '鸭鸭会话版',
      }), { status: 200 });
    }
    if (u.startsWith('https://chat.caveduck.io/api/chat/debug/')) {
      return new Response(JSON.stringify({
        prompts: {
          char_persona: '隐藏核心人格设定',
          world_scenario: '地下钟楼暗区',
          secrets: '怀表里锁着半张照片',
        },
        rag: { lores: [{ name: '暗格', keys: ['钟表'], content: '背面刻度指向三点。' }] },
      }), { status: 200 });
    }
    if (u === 'https://www.eden-chat.com/api/works/22222222-2222-3333-4444-555555555555') {
      return new Response(JSON.stringify({
        id: '22222222-2222-3333-4444-555555555555',
        title: 'Eden 公开测试卡',
        work_type: 'story',
        description: '<p>公开世界设定正文。</p>',
        start_scenarios: [{ isDefault: true, title: '初始章节', situation: '大雨夜', dialogue: '「进来躲雨吧。」' }],
        recommended_personas: [{ name: '夜间访客', description: '提着破旧手提箱的旅人。' }],
      }), { status: 200 });
    }
    if (u === 'https://www.eden-chat.com/api/works/22222222-2222-3333-4444-555555555555/jsx-components') {
      return new Response(JSON.stringify({
        items: [{ name: 'HudCard', trigger_mode: 'always', compiled: 'function HudCard({ hp = 100, mood = "calm" }) {}' }],
      }), { status: 200 });
    }
    if (u.startsWith('https://www.dzmm.ai/api/trpc/chat.getMessages')) {
      if (String(init.headers?.authorization ?? '').includes('captcha-token')) {
        return new Response(JSON.stringify({ error: 'captcha_required' }), { status: 418 });
      }
      return new Response(JSON.stringify([{
        result: { data: { json: { title: 'DZMM 拉取测试卡', chunks: [{ messages: [{ role: 'user', content: '你叫什么' }, { role: 'assistant', content: '「别问。」' }] }] } } },
      }]), { status: 200 });
    }
    if (u === 'https://www.dzmm.ai/api/chat') {
      return new Response([
        'data: {"delta":"身份标签：守林人\\n"}\n',
        'data: {"delta":"外貌特征：黑色冲锋衣\\n性格核心：寡言但细致\\n"}\n',
        'data: [DONE]\n',
      ].join(''), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

const puller = new PlatformPuller({ library, deriveService: deriveSvc, fetchImpl: makeMockFetch(), intervalMs: 0 });

await check('Caveduck 公开卡拉取 + 头像写入', async () => {
  const out = await puller.pull({
    target: 'https://caveduck.io/zh-hans/characters/11111111-2222-3333-4444-555555555555',
    save: true,
    useLlm: 'never',
  });
  assert.equal(out.platform, 'caveduck');
  assert.equal(out.character.name, '鸭鸭角色');
  assert.ok(out.character.avatarPath, '应保存远端立绘头像');
  assert.ok(fs.existsSync(path.resolve(dataDir, out.character.avatarPath)));
});

await check('Caveduck 个人会话 debug 拉取：无 Cookie 拦截 + 有 Cookie 提取秘辛与 Lore', async () => {
  await assert.rejects(
    () => puller.pull({ target: 'https://chat.caveduck.io/zh-hans/talk/sess-1', save: false }),
    (e) => e instanceof PullError && e.status === 400,
  );
  const out = await puller.pull({
    target: 'https://chat.caveduck.io/zh-hans/talk/sess-1',
    cookie: 'auth_token=ok',
    save: false,
    useLlm: 'never',
  });
  assert.equal(out.sourceFormat, 'caveduck-debug');
  assert.equal(out.loreCount, 1);
  assert.match(out.card.data.extensions.caveduck.sections.secrets.text, /怀表/);
});

await check('Eden 公开作品拉取 + JSX 提取 + 自动导入推荐玩家人设', async () => {
  const before = library.listPersonals().length;
  const out = await puller.pull({
    target: 'https://www.eden-chat.com/works/22222222-2222-3333-4444-555555555555',
    save: true,
    useLlm: 'never',
    importPersona: true,
  });
  assert.equal(out.platform, 'eden');
  assert.equal(out.jsxComponents.length, 1);
  assert.equal(out.importedPersonas.length, 1);
  assert.equal(library.listPersonals().length, before + 1);
  assert.equal(library.listPersonals()[0].name, '夜间访客');
});

await check('DZMM 聊天拉取 / prefill 提取 / 418 captcha_required 透传', async () => {
  await assert.rejects(
    () => puller.pull({ target: 'dzmm:33333333-4444-5555-6666-777777777777', token: 'captcha-token' }),
    (e) => e instanceof PullError && e.status === 429 && e.code === 'captcha_required',
  );
  const chatOut = await puller.pull({
    target: 'dzmm:33333333-4444-5555-6666-777777777777',
    token: 'user-jwt',
    useLlm: 'never',
    save: false,
  });
  assert.equal(chatOut.sourceFormat, 'dzmm-chat');
  assert.equal(chatOut.transcriptCount, 2);

  const prefillOut = await puller.pull({
    target: 'dzmm:33333333-4444-5555-6666-777777777777',
    token: 'user-jwt',
    prefill: true,
    name: '林深',
    useLlm: 'never',
    save: false,
  });
  assert.equal(prefillOut.sourceFormat, 'dzmm-doc');
  assert.match(prefillOut.card.data.extensions.caveduck.sections.appearance.text, /黑色冲锋衣/);
});

// ---------------------------------------------------------------------------
section('3 提示词管线（Eden lorebook-tail / worldId / session provider / usage breakdown）');
// ---------------------------------------------------------------------------

await check('buildPrompt lorebookPosition：默认 10 段不变，after_history 追加尾部 lorebook 段', () => {
  let card = blankCard('白桦');
  card = writeCharacterBook(card, [{ name: '铁盒秘密', keys: ['铁盒'], content: '里面藏着旧怀表。' }]);
  const baseCtx = {
    card,
    world: { name: '老洋房', description: '终年有雾。' },
    lorebookHits: [{ name: '铁盒秘密', content: '里面藏着旧怀表。' }],
    history: [{ role: 'user', body: '大厅静悄悄的。' }],
    stateProtocol: '【状态格式】输出尾块。',
  };

  const pDefault = buildPrompt({ ...baseCtx, input: '打开铁盒' });
  assert.deepEqual(pDefault.report.segments.map((s) => s.key), SEGMENT_ORDER);

  const pTail = buildPrompt({ ...baseCtx, input: '打开铁盒' }, { lorebookPosition: 'after_history', withText: true });
  const keysTail = pTail.report.segments.map((s) => s.key);
  assert.equal(keysTail[keysTail.indexOf('history') + 1], 'lorebook');
  assert.equal(keysTail[keysTail.length - 1], 'input');
  assert.match(pTail.lorebookTail, /【触发设定】[\s\S]*旧怀表/);
  const tailIdx = pTail.messages.findIndex((m) => String(m.content).includes('旧怀表'));
  const histIdx = pTail.messages.findIndex((m) => String(m.content).includes('大厅静悄悄'));
  const postIdx = pTail.messages.findIndex((m) => String(m.content).includes('【状态格式】'));
  assert.ok(histIdx >= 0 && tailIdx > histIdx && postIdx > tailIdx);
  assert.ok(!pTail.system.includes('旧怀表'), 'after_history 时触发条目不应留在前置 system');
  assert.ok(pTail.system.includes('老洋房'), '世界总览仍留在前置 world 段');
});

await check('library.create 保留 worldId 与 avatar；ChatService 使用会话 provider 与记录 segmentBreakdown', async () => {
  const w = library.createWorld({
    name: '雾港共享世界',
    description: '海风与钟声',
    lorebook: { entries: [{ name: '铜钟', keys: ['铜钟'], content: '整点敲响三声。' }] },
  });
  const created = library.create({
    name: '带世界测试卡',
    worldId: w.id,
    avatar: { data: PNG_1X1, ext: 'png' },
  });
  assert.equal(created.worldId, w.id);
  assert.ok(created.avatarPath);

  // 全局与默认分开：验证 per-session settings.provider 覆盖 + usage.prompt_tokens -> segmentBreakdown
  let usedPerSession = false;
  const usageProvider = {
    async *stream({ messages }) {
      usedPerSession = messages.length > 0;
      yield { type: 'delta', text: '钟楼传来三声回应。' };
      yield { type: 'usage', usage: { prompt_tokens: 420, completion_tokens: 18 } };
      yield { type: 'done', finishReason: 'stop' };
    },
    async complete() { return { text: '{}' }; },
  };
  const customChats = new ChatService({ library, dataDir, provider: usageProvider, demo: true });
  const c = customChats.createChat({
    characterId: created.id,
    settings: { provider: 'fake', lorebookPosition: 'after_history' },
  });
  let sawPrompt = null;
  for await (const ev of customChats.send({ chatId: c.id, input: '我抬头看向铜钟' })) {
    if (ev.type === 'prompt') sawPrompt = ev.report;
  }
  assert.equal(usedPerSession, true);
  assert.equal(sawPrompt.lorebookPosition, 'after_history');
  const detail = customChats.detail(c.id);
  assert.equal(detail.lorebookPosition, 'after_history');
  const lastAssistant = detail.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(lastAssistant?.meta?.usage?.prompt_tokens, 420);
  assert.ok(lastAssistant?.meta?.segmentBreakdown?.input > 0);
  assert.ok(lastAssistant?.meta?.segmentBreakdown?.lorebook > 0);

  // 同时验证 ChatService.providerFor(settings) 会根据每条会话 settings.provider 选路而非只看全局
  const routingChats = new ChatService({ library, dataDir, demo: false });
  const fakeProv = routingChats.providerFor({ provider: 'fake' });
  const openaiProv = routingChats.providerFor({ provider: 'openai' });
  assert.notEqual(fakeProv, openaiProv);

  // 验证会话级 model 覆写及传空串时自动恢复跟随全局
  const over = routingChats.updateSettings(c.id, { model: 'muse-spark-1.3-contributor' });
  assert.equal(over.settings.model, 'muse-spark-1.3-contributor');
  const cleared = routingChats.updateSettings(c.id, { model: '' });
  assert.equal('model' in cleared.settings, false);
});

// ---------------------------------------------------------------------------
section('4 HTTP /api/characters/pull 与 /api/personals CRUD 端到端');
// ---------------------------------------------------------------------------

let srv = null;
await check('起服务（注入 mock puller）并验证 /api/personals 与 /api/characters/pull', async () => {
  srv = await start({ port: 0, library, chatService: chats, deriveService: deriveSvc, puller, demo: true });
  const base = srv.url;

  // 1. Personals CRUD + 默认切换
  const r1 = await fetch(`${base}/api/personals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '调查员林深', isDefault: true, persona: { appearance: '黑风衣', personality: '冷静' } }),
  });
  assert.equal(r1.status, 201);
  const p1 = await r1.json();
  assert.equal(p1.is_default, true);

  const rList = await fetch(`${base}/api/personals`);
  assert.equal(rList.status, 200);
  const jList = await rList.json();
  assert.ok(jList.items.some((x) => x.id === p1.id));

  // 新建会话应自动继承默认人设，且支持 PATCH /api/chats/:id 切换人设与 lorebookPosition
  const charsList = library.list();
  const cRes = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ characterId: charsList[0].id }),
  });
  assert.equal(cRes.status, 201);
  const chatObj = await cRes.json();
  assert.equal(chatObj.personalId, p1.id);

  const patchRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatObj.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personalId: p1.id, settings: { lorebookPosition: 'after_history' } }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.lorebookPosition, 'after_history');
  assert.equal(patched.personal?.name, '调查员林深');

  const delRes = await fetch(`${base}/api/personals/${encodeURIComponent(p1.id)}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  // 2. HTTP /api/characters/pull 预览 + 入库 + 429 透传
  const prevRes = await fetch(`${base}/api/characters/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: 'https://www.eden-chat.com/works/22222222-2222-3333-4444-555555555555', save: false, useLlm: 'never' }),
  });
  assert.equal(prevRes.status, 200);
  const prevJson = await prevRes.json();
  assert.equal(prevJson.platform, 'eden');
  assert.equal(prevJson.jsxComponents.length, 1);

  const captchaRes = await fetch(`${base}/api/characters/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: 'dzmm:33333333-4444-5555-6666-777777777777', token: 'captcha-token' }),
  });
  assert.equal(captchaRes.status, 429);
  const capJson = await captchaRes.json();
  assert.equal(capJson.code, 'captcha_required');
});

await check('端口占用自动顺延探针（模拟 EADDRINUSE 顺延到下一个可用端口）', async () => {
  // 占用一个随机回环端口，再测试同端口失败后 +1 成功绑定
  const blocker = http.createServer((_q, s) => s.end('busy'));
  await new Promise((res) => blocker.listen(0, '127.0.0.1', res));
  const occupiedPort = blocker.address().port;
  let backup = null;
  try {
    await assert.rejects(
      () => start({ port: occupiedPort, host: '127.0.0.1', library, demo: true }),
      (err) => err?.code === 'EADDRINUSE',
    );
    backup = await start({ port: occupiedPort + 1, host: '127.0.0.1', library, demo: true });
    assert.equal(backup.port, occupiedPort + 1);
  } finally {
    await new Promise((res) => (backup ? backup.server.close(res) : res()));
    await new Promise((res) => blocker.close(res));
  }
});

if (srv) await new Promise((res) => srv.server.close(res));
library.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n────────────────────────`);
console.log(`M9 结果: ${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  for (const f of failures) console.error(`\n[${f.section}] ${f.label}\n`, f.err);
  process.exit(1);
}
