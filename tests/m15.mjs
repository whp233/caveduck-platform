// M15 验收：ST 预设 / 快捷回复 / 全局筛选 / 群聊 4 模式 / 导演层 / 多模态与表情差分 / /imagine / 翻译 / TTS / 通用 URL 导入 / 工具调用 / MCP / JS 插件沙箱 / tavern-home 加固与 v5 备份恢复。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { openStore, LATEST_VERSION } from '../src/store/index.js';
import { openLibrary } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { PlatformPuller } from '../src/service/puller.js';
import { start } from '../src/server/app.js';
import { blankCard } from '../src/core/card.js';
import { exportBuffer } from '../src/core/cardio.js';
import { blankPng } from '../src/core/png.js';
import { packCharx, makeZip } from '../src/core/charx.js';
import { buildPrompt } from '../src/core/prompt.js';
import { applyMacros } from '../src/core/macros.js';
import { isPatternUnsafe, applyRegexRules, normalizeRegexRules } from '../src/core/regex.js';
import { evaluateCondition } from '../src/core/conditionExpr.js';
import { createLiteralThinkingSplitter, isPlaceholderKey } from '../src/core/text.js';
import { classifyError, decideRetry } from '../src/core/retry.js';
import { parsePromptPreset } from '../src/core/promptPresets.js';
import { selectGroupSpeakers } from '../src/core/group.js';
import {
  extractMood, extractSceneMediaList, buildSceneImagesDirective, extractSceneImages,
} from '../src/core/expressions.js';
import { buildKnobDirectives, normalizeKnobs } from '../src/core/knobs.js';
import { prepareTtsText } from '../src/service/tts.js';
import { streamChat as openaiStream, toOpenAiApiMessages } from '../src/providers/openai.js';
import { toAnthropicMessages } from '../src/providers/anthropic.js';
import { toGeminiContents } from '../src/providers/gemini.js';
import { exportBackupZip, restoreBackupZip } from '../src/service/backup.js';
import * as extras from '../src/store/extras.js';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m15-'));
const TINY_PNG = blankPng();

// ---------------------------------------------------------------------------
section('1 tavern-home 加固（ReDoS 护栏 / 零 eval 求值 / thinking 分流 / DeepSeek 尾包 / 退避重试）');
// ---------------------------------------------------------------------------

await check('ReDoS 启发式拦截危险回溯表达式并放行合法规则', () => {
  assert.equal(isPatternUnsafe('(a+)+'), true);
  assert.equal(isPatternUnsafe('(a|aa)+'), true);
  assert.equal(isPatternUnsafe('(https?|ftp)://'), false);
  const rules = normalizeRegexRules(['(a+)+ => X', '你好 => 您好']);
  assert.equal(applyRegexRules('你好 aaaa', rules, 'prompt', 'all'), '您好 aaaa');
});

await check('零 eval 条件求值器与宏 {{#if}} / {{getvar}} / {{roll}} / {{group}}', () => {
  assert.equal(evaluateCondition('state.AFF >= 50 && !locked', { state: { AFF: 60 }, locked: false }), true);
  assert.equal(evaluateCondition('__proto__.polluted == undefined', {}), true);
  const txt = applyMacros(
    '群={{group}} 变量={{getvar::clue}} {{#if AFF >= 40}}信任{{else}}戒备{{/if}} 骰={{roll::2d6}}',
    { char: { name: '小雾' }, group: ['小雾', '阿明'], vars: { clue: '铜钥匙' }, state: { AFF: 55 }, rng: () => 0.5 },
  );
  assert.match(txt, /群=小雾、阿明 变量=铜钥匙 信任 骰=8/);
});

await check('流式 <thinking> 标签跨 chunk 分流 + OpenAI [DONE] 后尾包容错 + 重试策略', async () => {
  const texts = [];
  const thinks = [];
  const splitter = createLiteralThinkingSplitter((t) => texts.push(t), (t) => thinks.push(t));
  splitter.feed('先说一句<thin');
  splitter.feed('king>内心算计');
  splitter.feed('</thinking>正文落地');
  splitter.flush();
  assert.equal(texts.join(''), '先说一句正文落地');
  assert.equal(thinks.join(''), '内心算计');

  assert.equal(isPlaceholderKey('put-your-openai-key-here'), true);
  assert.equal(isPlaceholderKey('sk-test'), false);

  const enc = new TextEncoder();
  const raw = [
    'data: {"choices":[{"delta":{"content":"答案"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
    'data: [DONE]',
    'data: {"choices":[],"cost":"0.001"}',
  ].join('\n\n') + '\n\n';
  const evs = [];
  for await (const ev of openaiStream({
    baseUrl: 'http://mock/v1',
    apiKey: 'sk-test',
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({ start(c) { c.enqueue(enc.encode(raw)); c.close(); } }),
    }),
  })) evs.push(ev);
  assert.equal(evs.filter((e) => e.type === 'delta').map((e) => e.text).join(''), '答案');
  assert.equal(evs.at(-1).truncated, true);

  assert.equal(classifyError(Object.assign(new Error('429'), { status: 429 })), 'http');
  assert.equal(decideRetry('http', 1).action, 'retry');
  assert.equal(decideRetry('http', 3).action, 'give_up');
  assert.equal(decideRetry('config', 1).action, 'give_up');
});

// ---------------------------------------------------------------------------
section('2 Schema v5 / ST 预设导入 / 快捷回复 / 群聊 4 模式 + 导演层');
// ---------------------------------------------------------------------------

const dataDir = path.join(tmpRoot, 'data');
const store = openStore({ file: path.join(dataDir, 'platform.db') });
const lib = openLibrary({ store, dataDir });
const chatSvc = new ChatService({ library: lib, dataDir, demo: true });

const c1 = lib.create({ name: '艾莉莎', card: { ...blankCard('艾莉莎'), data: { ...blankCard('艾莉莎').data, personality: '冷静学者', first_mes: '她合上笔记。' } } });
const c2 = lib.create({ name: '布鲁诺', card: { ...blankCard('布鲁诺'), data: { ...blankCard('布鲁诺').data, personality: '话唠向导' } } });
const c3 = lib.create({ name: '塞琳娜', card: { ...blankCard('塞琳娜'), data: { ...blankCard('塞琳娜').data, personality: '沉默守卫' } } });

await check('Schema 迁移到 v5 且新表齐全', () => {
  const v = store.db.prepare('PRAGMA user_version').get().user_version;
  assert.equal(v, LATEST_VERSION);
  assert.equal(LATEST_VERSION, 5);
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ['chat_member', 'prompt_preset', 'quick_reply', 'variable', 'mcp_server', 'plugin']) {
    assert.ok(tables.includes(t), `缺少表 ${t}`);
  }
});

await check('parsePromptPreset 解析 ST 预设 + prompt_order + 按会话切换进 buildPrompt', () => {
  const stJson = {
    name: '测试小说预设',
    temperature: 0.7,
    prompts: [
      { identifier: 'main', name: 'Main Prompt', content: 'SYSTEM_ST_MAIN' },
      { identifier: 'extra', name: 'Style', content: 'RULE_ST_STYLE' },
      { identifier: 'disabledOne', name: 'Muted', enabled: false, content: 'SHOULD_NOT_APPEAR' },
      { identifier: 'jailbreak', name: 'Post-History', content: 'POST_ST_JB' },
    ],
    prompt_order: [{ order: [
      { identifier: 'main', enabled: true },
      { identifier: 'extra', enabled: true },
      { identifier: 'disabledOne', enabled: false },
      { identifier: 'jailbreak', enabled: true },
    ] }],
  };
  const parsed = parsePromptPreset(stJson);
  const saved = extras.createPromptPreset(store.db, { name: parsed.name, preset: parsed });
  const chat = chatSvc.createChat({ characterId: c1.id, settings: { promptPresetId: saved.id } });
  const prep = chatSvc.prepare(chat.id, '试一下预设');
  assert.ok(prep.prompt.system.includes('SYSTEM_ST_MAIN'));
  assert.ok(prep.prompt.system.includes('RULE_ST_STYLE'));
  assert.ok(!prep.prompt.system.includes('SHOULD_NOT_APPEAR'));
  assert.ok(prep.prompt.postHistory.includes('POST_ST_JB'));
});

await check('群聊 4 种发言模式（natural / all / manual / smart）+ 静音过滤 + 成员增删保护', async () => {
  const group = chatSvc.createChat({
    characterIds: [c1.id, c2.id, c3.id],
    isGroup: true,
    groupMode: 'all',
    title: '钟楼小队',
    greetingIndex: 0,
  });
  assert.equal(group.isGroup, true);
  assert.equal(group.members.length, 3);

  // 把 c3 静音，然后发一轮全员模式：应只出 c1 与 c2 两条回复
  chatSvc.updateMember(group.id, c3.id, { muted: true });
  const speakers = [];
  for await (const ev of chatSvc.send({ chatId: group.id, input: '大家怎么看？' })) {
    if (ev.type === 'turn_start') speakers.push(ev.speakerName);
  }
  assert.deepEqual(speakers, ['艾莉莎', '布鲁诺']);

  // @点名模式 + smart 选人（fake model 返回第一位活跃成员）
  const active = chatSvc.detail(group.id).members;
  assert.equal(selectGroupSpeakers({ mode: 'natural', members: active, input: '喂 @布鲁诺' })[0].characterId, c2.id);

  chatSvc.setGroupMode(group.id, 'smart');
  const smartSpeakers = [];
  for await (const ev of chatSvc.send({ chatId: group.id, input: '谁来开锁？' })) {
    if (ev.type === 'turn_start') smartSpeakers.push(ev.characterId);
  }
  assert.equal(smartSpeakers.length, 1);

  // 独立测试删除到仅剩 1 人时拒绝，不破坏钟楼小队多人群聊状态
  const gTmp = chatSvc.createChat({ characterIds: [c1.id, c2.id], isGroup: true, title: '散伙测试' });
  chatSvc.removeMember(gTmp.id, c2.id);
  assert.throws(() => chatSvc.removeMember(gTmp.id, c1.id), /至少需要保留/);
});

await check('导演层启用时产出节拍并进 prompt，关闭时不改变基线 10 段', async () => {
  const chat = chatSvc.createChat({ characterId: c1.id });
  const offPrompt = chatSvc.prepare(chat.id, '常规一句').prompt;
  assert.equal(offPrompt.report.segments.length, 10);

  chatSvc.updateSettings(chat.id, { directorEnabled: true, directorPacing: 'hold' });
  const evs = [];
  for await (const ev of chatSvc.send({ chatId: chat.id, input: '我盯着她的眼睛' })) evs.push(ev);
  const dirEv = evs.find((e) => e.type === 'director');
  assert.ok(dirEv && dirEv.plan.pacing === 'hold');
  const msgEv = evs.find((e) => e.type === 'message');
  assert.equal(msgEv.message.meta.director.pacing, 'hold');
});

// ---------------------------------------------------------------------------
section('3 多模态图片、表情图差分、/imagine、消息翻译、TTS 清洗与音色绑定');
// ---------------------------------------------------------------------------

await check('多模态附件跨三家 provider（OpenAI / Anthropic cache+prefill / Gemini）转换正确', () => {
  const sampleAtt = [{ mime: 'image/png', base64: TINY_PNG.toString('base64'), dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}` }];
  const msgs = [
    { role: 'system', content: '系统设定' },
    { role: 'user', content: '看这张图', attachments: sampleAtt },
  ];
  const oai = toOpenAiApiMessages(msgs);
  assert.equal(oai[1].content[1].type, 'image_url');

  const ant = toAnthropicMessages(msgs, { promptCache: true });
  assert.ok(Array.isArray(ant.messages[0].content));
  assert.equal(ant.messages[0].content[0].type, 'image');

  const gem = toGeminiContents(msgs);
  assert.equal(gem.contents[0].parts[0].inlineData.mimeType, 'image/png');
});

await check('CHARX 导入自动拆解表情差分 + mood 标签提取 + /imagine + 翻译 + TTS 清洗', async () => {
  const card = blankCard('表情角色');
  const zip = packCharx(card, [
    { name: 'assets/icon/main.png', data: TINY_PNG, compress: false },
    { name: 'assets/expressions/happy.png', data: TINY_PNG, compress: false },
  ]);
  const imp = lib.importBytes(zip, { filename: 'expr.charx' });
  assert.ok(imp.character.expressions.happy?.startsWith('/assets/expressions/'));

  const moodRes = extractMood('她笑了笑。[mood:happy]', imp.character.expressions);
  assert.equal(moodRes.mood, 'happy');
  assert.equal(moodRes.body, '她笑了笑。');

  const ttsClean = prepareTtsText('旁白 `code()` 【状态】[mood:happy] 「真正的台词！」', {
    readMode: 'quotes', skipCode: true, skipTags: true,
  });
  assert.equal(ttsClean, '真正的台词！');

  lib.updateVoice(imp.character.id, { provider: 'fake', voice: 'alloy', speed: 1.1 });
  const spoken = await chatSvc.tts.speak({ text: '「你好」', character: lib.detail(imp.character.id) });
  assert.equal(spoken.mode, 'audio');
  assert.equal(spoken.data.subarray(0, 4).toString('ascii'), 'RIFF');

  const gen = await chatSvc.images.generate({ prompt: '雨夜灯塔', settings: { imageProvider: 'fake' } });
  assert.ok(gen.url.startsWith('/assets/generated/'));
  assert.ok(fs.existsSync(path.join(dataDir, gen.relPath)));
});

// ---------------------------------------------------------------------------
section('4 通用 URL 导入 + 工具调用 + MCP (Client & Server) + .tpg 沙箱 + v5 备份恢复');
// ---------------------------------------------------------------------------

await check('通用 URL 导入：Chub API / HTML __NEXT_DATA__ / PNG 卡链 / 验证码阻断透传', async () => {
  const fakeCardPng = exportBuffer(blankCard('远端PNG卡'), { format: 'png', avatar: TINY_PNG }).data;
  const puller = new PlatformPuller({
    library: lib,
    intervalMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('api.chub.ai/api/characters/author/hero')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          arrayBuffer: async () => Buffer.from(JSON.stringify({
            node: {
              topics: ['奇幻', '测试'],
              definition: { name: 'Chub勇者', personality: '勇敢', first_message: '出发吧。' },
            },
          })),
        };
      }
      if (url.includes('janitorai.com/characters/cf')) {
        return {
          ok: false,
          status: 403,
          headers: new Headers({ 'content-type': 'text/html' }),
          arrayBuffer: async () => Buffer.from('<html>cf-browser-verification turnstile</html>'),
        };
      }
      if (url.endsWith('/hero.png')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'image/png' }),
          arrayBuffer: async () => fakeCardPng,
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        arrayBuffer: async () => Buffer.from('<html><script id="__NEXT_DATA__" type="application/json">{"props":{"char":{"name":"网页角色","personality":"细腻","first_message":"你来了。"}}}</script></html>'),
      };
    },
  });

  const chubRes = await puller.pull({ target: 'https://chub.ai/characters/author/hero', save: true });
  assert.equal(chubRes.character.name, 'Chub勇者');

  const pngRes = await puller.pull({ target: 'https://example.com/cards/hero.png', save: true });
  assert.equal(pngRes.character.name, '远端PNG卡');

  const htmlRes = await puller.pull({ target: 'https://janitorai.com/characters/normal', save: false });
  assert.equal(htmlRes.card.data.name, '网页角色');

  await assert.rejects(
    () => puller.pull({ target: 'https://janitorai.com/characters/cf' }),
    (e) => e.code === 'captcha_required',
  );
});

await check('HTTP 端到端：presets / quick-replies / uploads / translate / imagine / tools / MCP / real choice-deck .tpg / v5 备份恢复', async () => {
  const mockMcp = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      if (rpc.method === 'tools/list') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'echo_mcp', description: 'MCP回声', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } }));
        return;
      }
      if (rpc.method === 'tools/call') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { echoed: rpc.params.arguments?.msg || 'ok' } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
    });
  });
  await new Promise((r) => mockMcp.listen(0, '127.0.0.1', r));
  const mcpUrl = `http://127.0.0.1:${mockMcp.address().port}/mcp`;

  const srv = await start({ port: 0, library: lib, chatService: chatSvc, demo: true });
  const base = srv.url;
  try {
    // 1) MCP Client 同步 + HTTP 启用本地 MCP Server 并调用
    const mcpCreated = await (await fetch(`${base}/api/mcp/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'testmcp', transport: 'http', url: mcpUrl }),
    })).json();
    const synced = await (await fetch(`${base}/api/mcp/servers/${mcpCreated.id}/sync`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    assert.equal(synced.tools[0].name, 'echo_mcp');

    // 本地 POST /mcp 默认关闭 403，开启后正常工作
    const closedMcp = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(closedMcp.status, 403);

    await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ toolsEnabled: true, mcpServerEnabled: true, ttsProvider: 'fake' }),
    });
    const openMcp = await (await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_characters', arguments: {} } }),
    })).json();
    assert.ok(openMcp.result.content[0].text.includes('艾莉莎'));

    // 2) TavoJS 沙箱测试 + 真实 choice-deck-1.0.0.tpg（存在时直测，不存在时造同构 zip）
    const tpgPath = 'C:\\Users\\whp18\\dev\\choice-deck-1.0.0.tpg';
    const tpgBuf = fs.existsSync(tpgPath)
      ? fs.readFileSync(tpgPath)
      : makeZip([
        { name: 'manifest.json', data: Buffer.from(JSON.stringify({ id: 'choice-test', name: 'Choice', entry: 'entry.js', version: '1.0.0' })), compress: true },
        { name: 'entry.js', data: Buffer.from("tavo.plugin.on('message:added', async (ev) => { await tavo.variable.set('choiceDeck.state', { options: ['A'], messageId: ev.message.id }); });"), compress: true },
      ]);
    const importedPlg = await (await fetch(`${base}/api/plugins/import?filename=choice.tpg`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: tpgBuf,
    })).json();
    assert.ok(importedPlg.id);

    // 隔离性：沙箱不允许访问 process
    await assert.rejects(async () => {
      const p2 = chatSvc.plugins.install({ name: 'bad', code: 'process.exit(1);' });
      await chatSvc.plugins.testPlugin(p2.id);
    });

    // 3) Quick Reply CRUD + 全局筛选 GET /api/chats
    const qr = await (await fetch(`${base}/api/quick-replies`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: '推一下', command: 'push', content: '继续' }),
    })).json();
    assert.equal(qr.command, 'push');
    const groupChats = await (await fetch(`${base}/api/chats?kind=group&q=钟楼`)).json();
    assert.ok(groupChats.items.some((x) => x.isGroup && x.title.includes('钟楼')));

    // 4) 工具调用流式对话 + choice-deck 钩子落变量 + 翻译 + /imagine + 上传
    const up = await (await fetch(`${base}/api/uploads`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'pic.png', dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}` }),
    })).json();
    assert.ok(up.url.startsWith('/assets/uploads/'));

    const solo = chatSvc.createChat({ characterId: c1.id, settings: { toolsEnabled: true } });
    const streamRes = await fetch(`${base}/api/chats/${solo.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: '帮我掷骰 [tool:roll_dice {"expr":"2d6"}] ```OPTIONS\n1. 继续搜查\n2. 离开\n```',
        attachments: [up],
      }),
    });
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('event: tool'));
    const soloAfter = chatSvc.detail(solo.id);
    const lastAst = soloAfter.messages.at(-1);
    assert.equal(lastAst.meta.toolCalls[0].name, 'roll_dice');

    // 等异步 message:added 钩子完成写入变量
    await new Promise((r) => setTimeout(r, 80));
    const vars = extras.listVariables(store.db, { scope: `chat:${solo.id}` });
    assert.ok(vars['choiceDeck.state'] !== undefined);

    const tr = await (await fetch(`${base}/api/chats/${solo.id}/messages/${lastAst.id}/translate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetLang: 'en' }),
    })).json();
    assert.ok(tr.text.startsWith('[en]'));

    const imRes = await (await fetch(`${base}/api/chats/${solo.id}/imagine`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: '老教堂钟声' }),
    })).json();
    assert.ok(imRes.image.url.startsWith('/assets/generated/'));

    // 4b) 故事助推器 + 情境多图上传/列表/删除 + SSE 多图情境回复（含段落内嵌定位）
    const sm1 = await (await fetch(`${base}/api/characters/${c1.id}/scene-media`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tag: 'rain_alley', caption: '雨夜旧巷的青石板', dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}` }),
    })).json();
    assert.equal(sm1.sceneMedia.length, 1);
    const sm2 = await (await fetch(`${base}/api/characters/${c1.id}/scene-media?tag=clocktower&caption=${encodeURIComponent('雾港钟楼内部齿轮')}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: TINY_PNG,
    })).json();
    assert.equal(sm2.sceneMedia.length, 2);

    const multiChat = chatSvc.createChat({
      characterId: c1.id,
      settings: { storyBooster: true, multiImageReply: true },
    });
    assert.equal(multiChat.knobs.storyBooster, true);
    assert.equal(multiChat.knobs.multiImageReply, true);

    const multiRes = await fetch(`${base}/api/chats/${multiChat.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '推门走进雨夜里的钟楼。' }),
    });
    const multiSse = await multiRes.text();
    assert.ok(multiSse.includes('event: scene_images'));
    const multiAfter = chatSvc.detail(multiChat.id);
    const multiLast = multiAfter.messages.at(-1);
    assert.equal(multiLast.meta.sceneImages.length, 2);
    assert.equal(multiLast.meta.sceneImages[0].afterParagraph, 0);
    assert.equal(multiLast.meta.sceneImages[1].afterParagraph, 1);
    assert.ok(!multiLast.body.includes('[img:'));

    const delSm = await (await fetch(`${base}/api/characters/${c1.id}/scene-media/rain_alley`, { method: 'DELETE' })).json();
    assert.equal(delSm.sceneMedia.length, 1);

    // 5) v5 完整备份导出 + 清空表 + 在线恢复
    const bakZip = await (await fetch(`${base}/api/backup?secrets=1`)).arrayBuffer();
    const bakBuf = Buffer.from(bakZip);
    store.db.exec('DELETE FROM quick_reply; DELETE FROM prompt_preset; DELETE FROM mcp_server; DELETE FROM plugin;');
    const restored = await (await fetch(`${base}/api/backup/restore`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bakBuf,
    })).json();
    assert.equal(restored.ok, true);
    assert.ok(extras.listQuickReplies(store.db).length >= 1);
    assert.ok(extras.listPromptPresets(store.db).length >= 1);
    assert.ok(extras.listMcpServers(store.db).length >= 1);
    assert.ok(extras.listPlugins(store.db).length >= 1);
  } finally {
    await new Promise((r) => srv.server.close(r));
    await new Promise((r) => mockMcp.close(r));
  }
});

section('5 故事助推器（storyBooster）与多图情境回复（multiImageReply）');

await check('storyBooster 零改动基线 + 开启时注入破局指令（含 camelCase/snake_case 校验）', () => {
  const off = buildKnobDirectives({});
  assert.equal(off.knobs.storyBooster, false);
  assert.equal(off.knobs.multiImageReply, false);
  assert.equal(off.rulesAppend, '');
  assert.equal(off.postHistoryAppend, '');

  const on = buildKnobDirectives(normalizeKnobs({ story_booster: 'on', multi_image_reply: 1 }));
  assert.equal(on.knobs.storyBooster, true);
  assert.equal(on.knobs.multiImageReply, true);
  assert.ok(on.rulesAppend.includes('故事助推器'));
  assert.ok(on.postHistoryAppend.includes('剧情助推'));
});

await check('extractSceneMediaList 读取场景资产与 Caveduck media.expressions 语义描述 + CHARX 往返', () => {
  const richCard = blankCard('多图测试');
  richCard.data.extensions = {
    caveduck: {
      media: {
        expressions: [
          {
            key: 'snow-smile',
            label: '雪中微笑',
            internal: 'smiling girl standing under snowfall',
            poster: { localUrl: '/assets/chars/1/snow.webp' },
            video: { localUrl: '/assets/chars/1/snow.mp4' },
          },
          {
            key: 'candle-study',
            label: '书房烛光',
            internal: 'dimly lit library study with candles',
            static: { url: 'https://cdn.example/study.png' },
          },
        ],
      },
    },
  };
  const gallery = extractSceneMediaList(richCard, { includeExpressionsFallback: true });
  assert.equal(gallery.length, 2);
  assert.equal(gallery[0].videoUrl, '/assets/chars/1/snow.mp4');
  assert.ok(gallery[0].caption.includes('snowfall'));

  const dir = buildSceneImagesDirective(gallery, { enabled: true });
  assert.ok(dir.includes('snow-smile') && dir.includes('candle-study'));
  assert.equal(buildSceneImagesDirective(gallery, { enabled: false }), '');

  const parsed = extractSceneImages(
    '她推开窗，雪花落在睫毛上。\n[img:snow-smile]\n\n[img:missing_bad]\n转身走向摆着蜡烛的旧书桌。\n[scene:candle-study]',
    gallery,
  );
  assert.equal(parsed.images.length, 2);
  assert.equal(parsed.images[0].afterParagraph, 0);
  assert.equal(parsed.images[1].afterParagraph, 1);
  assert.ok(!parsed.body.includes('[img:') && !parsed.body.includes('[scene:'));

  // 无显式标签但开启 heuristic 时按正文关键词命中
  const heur = extractSceneImages('The girl stands in dimly lit library study with candles.', gallery, { allowHeuristic: true });
  assert.equal(heur.images[0].tag, 'candle-study');
  assert.equal(heur.images[0].source, 'heuristic');

  // CHARX 导出 → 导入往返保留 scenes/ 资产
  const c2 = lib.create({ name: '场景包测试', card: blankCard('场景包测试') });
  lib.addSceneMedia(c2.id, { tag: 'harbor', caption: '雾港木栈道', data: TINY_PNG, ext: 'png' });
  const charx = lib.export(c2.id, { format: 'charx' });
  const reimported = lib.importBytes(charx.data, { filename: 'scene-pack.charx' });
  assert.equal(reimported.character.sceneMedia.length, 1);
  assert.equal(reimported.character.sceneMedia[0].tag, 'harbor');
});

lib.close();
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }

console.log('\n──────────────────────────────────────────────────');
if (failures.length) {
  console.log(`FAIL  ${failures.length} 项失败（通过 ${pass} 项）`);
  for (const f of failures) console.error(`\n[${f.section}] ${f.label}\n${f.err.stack}`);
  process.exit(1);
}
console.log(`OK  ${pass} 项全部通过`);
