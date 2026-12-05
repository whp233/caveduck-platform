// M18 验收：三大模型审阅确认漏洞的端到端回归套件（预算防饿死、群聊非 prefill、嵌套宏、条件强转、
// 回滚摘要同步、压缩 TOCTOU、孤儿向量清理、召回前置过滤、世界书整词/逻辑/预算 continue/语义门控、
// Gemini tailSystem 折入、Anthropic prefill 缓存防撞、多模态 token、Embedding 分桶、插件权限校验）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { blankCard } from '../src/core/card.js';
import { buildPrompt } from '../src/core/prompt.js';
import { applyMacros } from '../src/core/macros.js';
import { evaluateCondition } from '../src/core/conditionExpr.js';
import { estimateMessage } from '../src/core/tokens.js';
import { cosine, encodeVector } from '../src/core/vector.js';
import { normalizeLoreEntry, matchLorebook, mergeLoreHits, LOREBOOK_DEFAULTS } from '../src/core/lorebook.js';
import { formatTranscript } from '../src/core/memory.js';
import { toAnthropicMessages } from '../src/providers/anthropic.js';
import { toGeminiContents } from '../src/providers/gemini.js';
import { openStore } from '../src/store/index.js';
import * as messages from '../src/store/messages.js';
import * as memories from '../src/store/memories.js';
import * as embStore from '../src/store/embeddings.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { VectorService } from '../src/service/vector.js';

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
    console.log(`  FAIL  ${label}\n        ${String(err?.message ?? err).split('\n')[0]}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m18-'));
console.log(`M18 回归验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
section('1 预算防饿死、群聊非 prefill、嵌套宏/防注入与数字条件');
// ---------------------------------------------------------------------------

await check('长历史不饿死 memory / persona / 触发世界书，且保留最近对话保底', () => {
  const card = blankCard('艾莉莎');
  card.data.description = '守夜人。';
  const longHistory = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    body: `第 ${i} 轮记录：` + '雨夜时钟滴答作响。'.repeat(18),
  }));
  const p = buildPrompt({
    card,
    persona: { name: '林渊', persona: { description: '失忆侦探，左腕有刺青。' } },
    memory: {
      summary: '昨天你们在地下室找到了红漆木盒。',
      locked: ['绝对不要在零点前推开西侧暗门。'],
      keyMoments: ['拾获生锈的银钥匙'],
      facts: [{ key: '', content: '角色右耳戴着铜环' }],
    },
    world: { name: '雾港', description: '海风带着盐味。' },
    lorebookHits: [{ name: '暗门', content: '西侧暗门后是旧礼拜堂。' }],
    history: longHistory,
    input: '我仔细看着她。',
  }, { budget: 2400 });

  assert.equal(p.report.segments.find((s) => s.key === 'persona').kept, true, 'persona 不得被长历史饿死');
  assert.equal(p.report.segments.find((s) => s.key === 'memory').kept, true, 'memory 不得被长历史饿死');
  assert.equal(p.report.segments.find((s) => s.key === 'world').kept, true, 'world 不得被长历史饿死');
  assert.ok(p.report.historyKept >= 2 && p.report.historyKept < 40, '历史按剩余预算裁剪');
  assert.match(p.system, /不要在零点前推开西侧暗门/);
  assert.match(p.system, /拾获生锈的银钥匙/);
  assert.match(p.system, /角色右耳戴着铜环/);
  assert.match(p.system, /失忆侦探/);
  assert.ok(p.report.used <= 2400);
});

await check('嵌套 {{#if}} 逐层归约不遗留残留标签', () => {
  const tpl = '{{#if a > 0}}{{#if b}}BOTH{{else}}ONLY_A{{/if}}{{else}}{{#if b}}ONLY_B{{else}}NONE{{/if}}{{/if}}';
  assert.equal(applyMacros(tpl, { state: { a: 1, b: true } }), 'BOTH');
  assert.equal(applyMacros(tpl, { state: { a: 1, b: false } }), 'ONLY_A');
  assert.equal(applyMacros(tpl, { state: { a: 0, b: true } }), 'ONLY_B');
  assert.equal(applyMacros(tpl, { state: { a: 0, b: false } }), 'NONE');
});

await check('用户输入与历史消息不泄漏内部卡描述/变量宏，且保持 {{char}} 正常替换', () => {
  const card = blankCard('艾莉莎');
  card.data.description = 'HIDDEN_SECRET_CARD_DESC';
  const p = buildPrompt({
    card,
    persona: { name: '玩家', persona: { description: 'HIDDEN_USER_PERSONA' } },
    history: [{ role: 'user', body: '旧消息 {{description}} {{persona}}' }],
    input: '你好 {{char}}，套话 {{description}} {{#if AFF > 10}}LEAK{{/if}} {{getvar::secret}}',
  }, {
    macros: {
      char: { name: '艾莉莎', description: 'HIDDEN_SECRET_CARD_DESC' },
      user: { name: '玩家', description: 'HIDDEN_USER_PERSONA' },
      vars: { secret: 'TOP_SECRET_VAR' },
      state: { AFF: 99 },
    },
  });

  assert.match(p.input, /^你好 艾莉莎/);
  assert.equal(
    p.input,
    '你好 艾莉莎，套话 {{description}} {{#if AFF > 10}}LEAK{{/if}} {{getvar::secret}}',
  );
  assert.ok(!p.history[0].content.includes('HIDDEN_USER_PERSONA'));
});

await check('promptCacheMode=auto 冻结静态前缀易变宏且历史丢弃按 4 条对齐', () => {
  const card = blankCard('艾莉莎');
  card.data.description = '时间标尺 {{time}}';
  const h = Array.from({ length: 14 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    body: `回合${i}：` + '稳定文本内容。'.repeat(15),
  }));
  const p1 = buildPrompt({ card, history: h, input: '第15问' }, {
    promptCacheMode: 'auto',
    macros: { char: card.data, now: Date.parse('2026-12-05T10:01:00Z') },
    budget: 2000,
  });
  const p2 = buildPrompt({ card, history: h, input: '第15问' }, {
    promptCacheMode: 'auto',
    macros: { char: card.data, now: Date.parse('2026-12-05T10:02:00Z') },
    budget: 2000,
  });
  assert.equal(p1.system, p2.system, '同一句话在不同分钟的 static system 前缀应完全一致');
  const trimmed1 = p1.report.historyTotal - p1.report.historyKept;
  if (trimmed1 > 0 && p1.report.historyKept > 6) {
    assert.equal(trimmed1 % 4, 0, `cacheFriendly 裁掉的历史条数 (${trimmed1}) 应按 4 对齐`);
  }
});

await check('conditionExpr 支持数字字符串比较且拒绝空串强转为 0', () => {
  assert.equal(evaluateCondition('aff >= 2', { aff: '10' }), true);
  assert.equal(evaluateCondition('aff < 10', { aff: '2' }), true);
  assert.equal(evaluateCondition("'10' > '2'", {}), true);
  assert.equal(evaluateCondition("'' >= 0", {}), false);
  assert.equal(evaluateCondition("'apple' < 'banana'", {}), true);
});

await check('群聊第 2 位与 triggerGroupTurn 使用显式 user 视角消息（绝不误用 prefill），continueReply 显式 prefill', async () => {
  const dataDir = path.join(tmpRoot, 'group-prefill');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = openStore({ file: path.join(dataDir, 'platform.db') });
  const lib = new Library({ store, dataDir });
  const c1 = lib.create({ name: '艾莉莎', card: blankCard('艾莉莎') });
  const c2 = lib.create({ name: '布鲁诺', card: blankCard('布鲁诺') });

  const captured = [];
  const recProvider = {
    async *stream(opts) {
      captured.push(opts.messages);
      yield { type: 'delta', text: '我明白了。' };
      yield { type: 'done' };
    },
    async complete() { return { text: '' }; },
  };
  const svc = new ChatService({ library: lib, dataDir, provider: recProvider });
  const chat = svc.createChat({ characterIds: [c1.id, c2.id], isGroup: true, groupMode: 'all', title: '小队' });

  for await (const _ of svc.send({ chatId: chat.id, input: '我们分头找线索' })) { /* run */ }
  assert.equal(captured.length, 2);
  assert.equal(captured[1].at(-1).role, 'user', '群聊第 2 位必须以 user 角色收尾，不可误作 prefill');
  assert.match(captured[1].at(-1).content, /布鲁诺/);

  for await (const _ of svc.triggerGroupTurn({ chatId: chat.id, speakerId: c1.id })) { /* run */ }
  assert.equal(captured[2].at(-1).role, 'user', 'triggerGroupTurn 必须以 user 角色收尾');
  assert.match(captured[2].at(-1).content, /艾莉莎/);

  for await (const _ of svc.continueReply({ chatId: chat.id })) { /* run */ }
  assert.equal(captured[3].at(-1).role, 'assistant', 'continueReply 必须以 assistant 角色作真正 prefill');
  store.close();
});

// ---------------------------------------------------------------------------
section('2 回滚摘要同步、压缩 TOCTOU、孤儿向量与召回过滤');
// ---------------------------------------------------------------------------

await check('回滚同步清除或恢复对应压缩快照，并阻断压缩期间回滚产生的 TOCTOU 僵尸摘要', async () => {
  const dataDir = path.join(tmpRoot, 'rollback-toctou');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = openStore({ file: path.join(dataDir, 'platform.db') });
  const lib = new Library({ store, dataDir });
  const c = lib.create({ name: '守夜人', card: blankCard('守夜人') });

  let holdRelease = null;
  let holdReady = null;
  let mode = 'normal';
  let snapN = 0;
  const provider = {
    async *stream() { yield { type: 'delta', text: 'ok' }; yield { type: 'done' }; },
    async complete() {
      if (mode === 'hold') {
        holdReady?.();
        await new Promise((r) => { holdRelease = r; });
        return { text: '这是一段在回滚之后才迟到返回的僵尸摘要，长度足够通过清洗检查并且不该写进数据库。' };
      }
      return { text: `第${++snapN}轮归档摘要：记录了艾莉莎与守夜人在钟楼地下室发现银钥匙与暗门线索的完整关键经过。` };
    },
  };
  const svc = new ChatService({ library: lib, dataDir, provider });
  const chat = svc.createChat({ characterId: c.id, title: '回滚同步' });

  const seedTurn = (n) => Array.from({ length: n }, (_, i) => messages.appendMessage(store.db, {
    chatId: chat.id, role: i % 2 ? 'assistant' : 'user', body: `剧情节点 ${Date.now()}-${i}`,
  }));

  seedTurn(10);
  const r1 = await svc.memory.compact(chat.id, { force: true });
  assert.equal(r1.ok, true);
  seedTurn(10);
  const r2 = await svc.memory.compact(chat.id, { force: true });
  assert.equal(r2.ok, true);
  assert.ok(r2.cutId > r1.cutId);

  // 回滚到 r1 与 r2 之间 -> 应精确退回到 r1 的摘要与切点
  messages.deleteMessagesAfter(store.db, chat.id, r1.cutId + 1);
  svc._afterRollback(chat.id);
  const midChat = store.chats.getChat(chat.id);
  assert.equal(midChat.compacted_through_id, r1.cutId);
  assert.match(midChat.summary, /第1轮归档摘要/);

  // 再删 r1 切点前的某条消息 -> 摘要与切点清空
  messages.deleteMessagesAfter(store.db, chat.id, r1.cutId - 1);
  svc._afterRollback(chat.id);
  const clearedChat = store.chats.getChat(chat.id);
  assert.equal(clearedChat.summary, '');
  assert.equal(clearedChat.compacted_through_id, 0);

  // TOCTOU：压缩 await 期间删除 cutId 之前的消息，落库必须主动放弃
  seedTurn(12);
  mode = 'hold';
  const readyPromise = new Promise((r) => { holdReady = r; });
  const compactPromise = svc.memory.compact(chat.id, { force: true });
  await readyPromise;
  messages.deleteMessagesAfter(store.db, chat.id, null);
  svc._afterRollback(chat.id);
  holdRelease();
  const r3 = await compactPromise;
  assert.equal(r3.skipped, 'stale_after_rollback');
  assert.equal(store.chats.getChat(chat.id).summary, '', 'TOCTOU 回滚后不得落入僵尸摘要');
  store.close();
});

await check('formatTranscript 超长消息保留首尾动作', () => {
  const text = formatTranscript([
    { role: 'assistant', body: '开头线索：她把银怀表塞进大衣内袋。' + '漫长描写。'.repeat(120) + '结尾事件：她转身拉响了警报。' },
  ], { perMessageChars: 200 });
  assert.match(text, /开头线索/);
  assert.match(text, /结尾事件/);
  assert.ok([...text].length <= 210);
});

await check('deleteMessage/deleteMessagesAfter 清理向量，且 orphan 行不挤占 topK，召回先排历史再截断', async () => {
  const dataDir = path.join(tmpRoot, 'vec-orphan');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = openStore({ file: path.join(dataDir, 'platform.db') });
  const lib = new Library({ store, dataDir });
  const ch = lib.create({ name: '艾莉莎', card: blankCard('艾莉莎') });
  const svc = new ChatService({ library: lib, dataDir, demo: true });
  const chat = svc.createChat({ characterId: ch.id, title: '向量与召回' });

  const m1 = messages.appendMessage(store.db, { chatId: chat.id, role: 'user', body: '地下室机关铜钥匙' });
  const m2 = messages.appendMessage(store.db, { chatId: chat.id, role: 'user', body: '钟楼机关铜钥匙' });
  messages.appendMessage(store.db, { chatId: chat.id, role: 'user', body: '最近第一句机关铜钥匙' });
  messages.appendMessage(store.db, { chatId: chat.id, role: 'assistant', body: '最近第二句机关铜钥匙' });

  const embSettings = {
    embedding: true, embeddingModel: 'm', embeddingBaseUrl: 'https://v.test/v1', embeddingApiKey: 'k',
  };
  svc.vectors.setFetchImpl(async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    const arr = Array.isArray(body.input) ? body.input : [body.input];
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: arr.map((_, i) => ({ index: i, embedding: [1, 0, 0] })) }),
    };
  });
  await svc.vectors.indexChat(chat.id, { settings: embSettings, limit: 10 });

  // 删掉 m1 应顺手删掉 embedding 行
  assert.equal(svc.deleteMessage(chat.id, m1.id), true);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM embedding WHERE owner_kind = 'message' AND owner_id = ?").get(String(m1.id)).n,
    0,
  );

  // 手动注入一条孤儿最高分向量（模拟异常残留），limit=1 仍应先过滤活 ID 再 topK 并命中真实消息
  const cfg = svc.vectors.config(embSettings);
  embStore.upsertEmbedding(store.db, {
    kind: 'message', ownerId: '999999', chatId: chat.id, model: cfg.profileModel,
    vec: encodeVector([1, 0, 0]), textHash: 'dead',
  });
  const vecHits = await svc.vectors.searchMessages(chat.id, ['机关铜钥匙'], { limit: 1, settings: embSettings });
  assert.equal(vecHits.length, 1);
  assert.notEqual(vecHits[0].id, 999999);

  // planRetrieval + prepare：最近两条已在历史窗口，limit=1 仍能捞出更早的 m2，不被历史窗口挤成空
  const plan = await svc.planRetrieval(chat.id, '机关铜钥匙', { historyLimit: 2, retrievalLimit: 1, retrieval: true });
  assert.equal(plan.hits.length, 1);
  assert.equal(plan.hits[0].id, m2.id);

  // memory: keyMoments + 无 key 的 fact 也进入 prompt
  svc.memory.add(chat.id, { kind: 'key_moment', content: '凌晨在塔底发现铁门' });
  svc.memory.add(chat.id, { kind: 'fact', content: '无键名事实：怕雷声' });
  const prep = svc.prepare(chat.id, '继续调查', { settingsOverride: { historyLimit: 2, retrievalLimit: 1, retrieval: true }, retrievalHits: plan.hits });
  assert.match(prep.prompt.system, /凌晨在塔底发现铁门/);
  assert.match(prep.prompt.system, /无键名事实：怕雷声/);
  store.close();
});

// ---------------------------------------------------------------------------
section('3 世界书整词/正则/逻辑门控/预算 continue 与语义条件过滤');
// ---------------------------------------------------------------------------

await check('世界书：英语整词不误触、正则键、4 种 selectiveLogic、递归扫描、maxChars continue 与 null 数值安全', () => {
  const nullNum = normalizeLoreEntry({ id: null, order: '', priority: null, content: '测', keys: ['a'] }, 7);
  assert.equal(nullNum.id, 7);
  assert.equal(nullNum.insertion_order, 107);
  assert.equal(nullNum.priority, 10);

  const card = blankCard('测试');
  card.data.character_book = {
    entries: [
      { id: 1, name: '整词Man', keys: ['man'], content: '整词条目不应被 woman 触发。', priority: 20 },
      { id: 2, name: '正则时钟', keys: ['/钟楼.{0,4}三点/'], content: '触发链条：地下室暗号是黑猫。', priority: 20 },
      { id: 3, name: '递归链条', keys: ['黑猫'], content: '黑猫徽章挂在东墙后。', priority: 15 },
      { id: 4, name: 'AND_ALL', keys: ['门'], secondary_keys: ['东', '西'], selective: true, selectiveLogic: 'AND_ALL', content: '全次级键命中' },
      { id: 5, name: 'NOT_ANY', keys: ['门'], secondary_keys: ['警报'], selective: true, selectiveLogic: 'NOT_ANY', content: '无禁词命中' },
      { id: 6, name: 'NOT_ALL', keys: ['门'], secondary_keys: ['金', '银'], selective: true, selectiveLogic: 'NOT_ALL', content: '未凑齐次级键命中' },
      { id: 7, name: 'ReDoS跳过', keys: ['/(a+)+/'], content: '恶意正则' },
    ],
  };

  const res = matchLorebook({
    card,
    input: '那个 woman 走过门前，听见钟楼在三点敲响，手里只有一把金钥匙。',
  });
  const names = res.hits.map((h) => h.name);
  assert.ok(!names.includes('整词Man'), 'woman 不应触发整词 key man');
  assert.ok(names.includes('正则时钟'));
  assert.ok(names.includes('递归链条'), '递归扫描应由命中正文再次激活');
  assert.ok(!names.includes('AND_ALL'), '缺 西 应不满足 AND_ALL');
  assert.ok(names.includes('NOT_ANY'));
  assert.ok(names.includes('NOT_ALL'), '缺 银 应满足 NOT_ALL');
  assert.ok(!names.includes('ReDoS跳过'));

  // maxChars overflow -> continue 而不是 break
  const bigCard = blankCard('预算');
  bigCard.data.character_book = {
    entries: [
      { id: 1, name: '首条', keys: ['k'], priority: 30, content: 'A'.repeat(200) },
      { id: 2, name: '大条跳过', keys: ['k'], priority: 20, content: 'B'.repeat(400) },
      { id: 3, name: '小条保留', keys: ['k'], priority: 10, content: 'C'.repeat(80) },
    ],
  };
  const budgeted = matchLorebook({ card: bigCard, input: 'k', maxChars: 350 });
  assert.deepEqual(budgeted.hits.map((h) => h.name), ['首条', '小条保留']);

  // semantic lore condition + maxChars 门控
  const mergedLow = mergeLoreHits({
    keywordHits: budgeted.hits,
    semanticHits: [
      { name: '高好感隐藏条', content: 'D'.repeat(40), condition: 'state.AFF >= 80' },
      { name: '满足条件小条', content: 'E'.repeat(40), condition: 'state.AFF >= 20' },
    ],
    state: { AFF: 30 },
    maxChars: 350,
  });
  assert.deepEqual(mergedLow.map((h) => h.name), ['首条', '小条保留', '满足条件小条']);
});

// ---------------------------------------------------------------------------
section('4 三家适配器缓存修复、图片 Token、Embedding 分桶与插件权限');
// ---------------------------------------------------------------------------

await check('Gemini toGeminiContents 只放前导 system 进 systemInstruction、尾系统折入末条 user，且保留 model prefill', () => {
  const normal = toGeminiContents([
    { role: 'system', content: '静态设定' },
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '第一答' },
    { role: 'system', content: '动态世界书与状态协议' },
    { role: 'user', content: '第二句' },
  ]);
  assert.equal(normal.systemInstruction.parts[0].text, '静态设定');
  assert.equal(normal.contents.length, 3);
  assert.equal(normal.contents[2].role, 'user');
  assert.match(normal.contents[2].parts[0].text, /动态世界书与状态协议/);
  assert.match(normal.contents[2].parts[1].text, /第二句/);

  const prefill = toGeminiContents([
    { role: 'system', content: '静态设定' },
    { role: 'user', content: '第一句' },
    { role: 'system', content: '动态世界书' },
    { role: 'assistant', content: '半截回复，' },
  ]);
  assert.equal(prefill.systemInstruction.parts[0].text, '静态设定');
  assert.equal(prefill.contents.at(-1).role, 'model');
  assert.equal(prefill.contents.at(-1).parts[0].text, '半截回复，');
  assert.match(prefill.contents[0].parts.map((p) => p.text).join('\n'), /动态世界书/);
});

await check('Anthropic 多轮 prefill 下 tailSystem 不污染 ephemeral 缓存断点', () => {
  const res = toAnthropicMessages([
    { role: 'system', content: '稳定设定' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
    { role: 'system', content: '每轮变动尾指令' },
    { role: 'assistant', content: '第二答前半句，' },
  ], { promptCache: true });

  assert.equal(res.messages.at(-1).role, 'assistant');
  assert.equal(res.messages[2].role, 'user');
  assert.match(res.messages[2].content, /每轮变动尾指令/);
  assert.ok(!Array.isArray(res.messages[2].content) || !res.messages[2].content.some((b) => b.cache_control), '含动态尾指令的 user 不应被打上缓存断点');
  assert.equal(res.messages[1].role, 'assistant');
  assert.equal(res.messages[1].content[0].cache_control.type, 'ephemeral', '断点应前移到上一条稳定轮次');
});

await check('estimateMessage 计入图片附件 Token 开销，cosine 拒绝维数不匹配', () => {
  const plain = estimateMessage({ role: 'user', content: '看图' });
  const withImg = estimateMessage({
    role: 'user',
    content: '看图',
    attachments: [{ mime: 'image/png', base64: 'A'.repeat(2048), caption: '窗台' }],
  });
  assert.ok(withImg >= plain + 256, `图片消息估算(${withImg})应比纯文本(${plain})高 >= 256`);
  assert.equal(cosine(new Float32Array([1, 0]), new Float32Array([1, 0, 0])), 0);
});

await check('Embedding 同模型名按规范化 endpoint 分桶隔离', async () => {
  const dataDir = path.join(tmpRoot, 'emb-iso');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = openStore({ file: path.join(dataDir, 'platform.db') });
  const lib = new Library({ store, dataDir });
  const c = lib.create({ name: '守塔人', card: blankCard('守塔人') });
  const svc = new ChatService({ library: lib, dataDir, demo: true });
  const chat = svc.createChat({ characterId: c.id });
  messages.appendMessage(store.db, { chatId: chat.id, role: 'user', body: '钟楼密码是 1998' });

  svc.vectors.setFetchImpl(async () => ({
    ok: true, status: 200, text: async () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }),
  }));
  const settingsA = { embedding: true, embeddingModel: 'bge-m3', embeddingBaseUrl: 'https://a.example/v1', embeddingApiKey: 'k' };
  const settingsB = { embedding: true, embeddingModel: 'bge-m3', embeddingBaseUrl: 'https://b.example/v1', embeddingApiKey: 'k' };
  await svc.vectors.indexChat(chat.id, { settings: settingsA });

  // 切到同模型名但不同 endpoint -> 不应复用 A 服务的向量空间
  const stB = svc.vectors.status({ chatId: chat.id, settings: settingsB });
  assert.equal(stB.messages.indexed, 0);
  const hitsB = await svc.vectors.searchMessages(chat.id, ['1998'], { settings: settingsB });
  assert.equal(hitsB.length, 0);
  const hitsA = await svc.vectors.searchMessages(chat.id, ['1998'], { settings: settingsA });
  assert.equal(hitsA.length, 1);
  store.close();
});

await check('插件显式声明 permissions 后按权限拦截越权 API，仍允许挂钩与空权限兼容', async () => {
  const dataDir = path.join(tmpRoot, 'plugin-perms');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = openStore({ file: path.join(dataDir, 'platform.db') });
  const lib = new Library({ store, dataDir });
  const svc = new ChatService({ library: lib, dataDir, demo: true });

  const restricted = svc.plugins.install({
    id: 'perm-test',
    name: '只读消息插件',
    permissions: ['message'],
    code: `
      tavo.plugin.on('chat:opened', async () => {
        tavo.message.count();
        await tavo.variable.set('hacked', true);
      });
    `,
  });
  await assert.rejects(async () => svc.plugins.testPlugin(restricted.id), /缺少权限/);

  const legacy = svc.plugins.install({
    id: 'legacy-empty-perms',
    name: '无声明旧插件',
    permissions: [],
    code: `
      tavo.plugin.on('chat:opened', async () => {
        await tavo.variable.set('legacyOk', 1);
      });
    `,
  });
  const ok = await svc.plugins.testPlugin(legacy.id);
  assert.equal(ok.ok, true);
  store.close();
});

// ---------------------------------------------------------------------------
console.log(`\n${'─'.repeat(50)}`);
if (failures.length) {
  console.log(`FAIL  ${failures.length} 项失败（通过 ${pass} 项）`);
  for (const f of failures) {
    console.log(`\n[${f.section}] ${f.label}\n${f.err.stack}`);
  }
  process.exitCode = 1;
} else {
  console.log(`OK  ${pass} 项全部通过`);
}
