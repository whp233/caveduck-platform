// M4 验收：记忆压缩 —— 纯逻辑 / 服务 / 提示词 / HTTP / 100 轮漂移。
//
// 跑法：node tests/m4.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MEMORY_DEFAULTS, resolveOptions, shouldCompact, planCompaction,
  formatTranscript, buildCompactMessages, cleanSummary, describeCompaction,
} from '../src/core/memory.js';
import { MIGRATIONS, openDb, LATEST_VERSION } from '../src/store/db.js';
import { openStore } from '../src/store/index.js';
import { blankCard } from '../src/core/card.js';
import { Library } from '../src/service/library.js';
import { ChatService } from '../src/service/chat.js';
import { DEFAULT_SETTINGS } from '../src/service/settings.js';
import { start } from '../src/server/app.js';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caveduck-m4-'));
console.log(`M4 记忆验收 · Node ${process.version}`);

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------
const GOOD_SUMMARY = `艾莉莎在钟楼下把钥匙交给了你，说明校规第三条并不是给人看的。`
  + `塞西尔在礼拜后警告不要相信舍监。时间推进到当晚十点，走廊里有人来回走动。`;

/** 造一个「库 + ChatService」，provider 可注入。 */
function makeEnv({ complete, stream } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'env-'));
  const store = openStore({ file: path.join(dir, 'test.db') });
  const library = new Library({ store, dataDir: dir });

  const calls = { complete: 0, stream: 0 };
  const provider = {
    async *stream(opts) {
      calls.stream++;
      if (stream) { yield* stream(opts); return; }
      yield { type: 'delta', text: '她把钥匙推到你面前，没有解释。' };
      yield { type: 'done' };
    },
    async complete(opts) {
      calls.complete++;
      if (complete) return complete(opts, calls);
      return { text: GOOD_SUMMARY };
    },
  };

  const svc = new ChatService({
    library,
    dataDir: dir,
    settings: {
      ...DEFAULT_SETTINGS,
      provider: 'fake',
      apiKey: 'test-key',
      baseUrl: 'http://stub',
      model: 'stub-model',
    },
    provider,
  });

  const character = library.create({ card: blankCard('艾莉莎') });
  const chat = svc.createChat({ characterId: character.id, title: '测试会话' });

  return {
    dir, store, library, svc, provider, calls, character, chat,
    seed(n, { prefix = '第', keywordAt = 0 } = {}) {
      for (let i = 1; i <= n; i++) {
        const body = i === keywordAt
          ? '阿德莱德站在钟楼下面，手里握着一串钥匙。'
          : `${prefix}${i}轮：她说了句话，走廊里安静下来。`;
        store.messages.appendMessage( {
          chatId: chat.id,
          role: i % 2 ? 'user' : 'assistant',
          body,
        });
      }
    },
    close() { store.close(); },
  };
}

// ---------------------------------------------------------------------------
// 1. 纯逻辑
// ---------------------------------------------------------------------------
section('1 核心逻辑');

await check('默认参数', () => {
  const o = resolveOptions({});
  assert.equal(o.enabled, true);
  assert.equal(o.keepRecent, MEMORY_DEFAULTS.keepRecent);
  assert.equal(o.threshold, MEMORY_DEFAULTS.threshold);
});

await check('设置覆盖 + 夹值', () => {
  const o = resolveOptions({ memoryThreshold: 1, memoryKeepRecent: 999, summaryMaxChars: 99999 });
  assert.equal(o.threshold, 6, '下限 6');
  assert.equal(o.keepRecent, 40, '上限 40');
  assert.equal(o.summaryMaxChars, 2000, '上限 2000');
});

await check('阈值判定 / force', () => {
  assert.equal(shouldCompact({ uncompacted: 10 }, { threshold: 24 }), false);
  assert.equal(shouldCompact({ uncompacted: 24 }, { threshold: 24 }), true);
  assert.equal(shouldCompact({ uncompacted: 9, keepRecent: 8 }, { force: true }), true);
  assert.equal(shouldCompact({ uncompacted: 8, keepRecent: 8 }, { force: true }), false);
});

await check('切分：保留最近 N 条', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, role: 'user', body: `第${i + 1}句` }));
  const plan = planCompaction(rows, { keepRecent: 3, maxBatch: 100 });
  assert.equal(plan.old.length, 7);
  assert.equal(plan.keep.length, 3);
  assert.equal(plan.cutId, 7);
  assert.equal(plan.keptFromId, 8);
});

await check('单次压缩条数有上限', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, role: 'user', body: `第${i + 1}句` }));
  const plan = planCompaction(rows, { keepRecent: 8, maxBatch: 40 });
  assert.equal(plan.old.length, 40);
  assert.equal(plan.cutId, 40);
});

await check('空正文（纯状态块）不参与、不当切点', () => {
  const rows = [
    { id: 1, role: 'user', body: '有内容' },
    { id: 2, role: 'assistant', body: '   ' },
    { id: 3, role: 'user', body: '也有内容' },
    { id: 4, role: 'assistant', body: '' },
    { id: 5, role: 'user', body: '还有内容' },
  ];
  const plan = planCompaction(rows, { keepRecent: 2, maxBatch: 10 });
  assert.equal(plan.old.length, 1);
  assert.equal(plan.cutId, 1);
});

await check('不够压时返回 null', () => {
  const rows = [{ id: 1, role: 'user', body: 'a' }, { id: 2, role: 'user', body: 'b' }];
  assert.equal(planCompaction(rows, { keepRecent: 8 }), null);
  assert.equal(planCompaction([], { keepRecent: 8 }), null);
});

await check('transcript 角色名与截断', () => {
  const text = formatTranscript([
    { role: 'user', body: '玩家说的话' },
    { role: 'assistant', body: '叙事'.repeat(100) },
    { role: 'system', body: '旁白' },
  ], { perMessageChars: 10 });
  const lines = text.split('\n');
  assert.equal(lines[0], '玩家：玩家说的话');
  assert.ok(lines[1].startsWith('叙事：'));
  assert.ok([...lines[1]].length < 20);
  assert.ok(lines[2].startsWith('旁白：'));
});

await check('压缩提示词带旧摘要与记录', () => {
  const msgs = buildCompactMessages({ summary: '旧摘要内容', transcript: '玩家：你好' });
  assert.equal(msgs[0].role, 'system');
  const text = msgs[1].content;
  assert.ok(text.includes('旧摘要内容'));
  assert.ok(text.includes('玩家：你好'));
  assert.ok(text.includes('200–400 字'));
});

await check('清洗：代码块 / 前缀 / 列表符', () => {
  const raw = '```markdown\n前情提要：\n- 第一件事发生了。\n- 第二件事也发生了。\n```';
  const s = cleanSummary(raw, { minChars: 10 });
  assert.ok(!s.includes('```'));
  assert.ok(!s.startsWith('前情提要'));
  assert.ok(!s.includes('- '));
});

await check('清洗：超长按句末截断', () => {
  const raw = '这是一句测试用的长句子。'.repeat(50);
  const s = cleanSummary(raw, { maxChars: 60, minChars: 10 });
  assert.ok([...s].length <= 60);
  assert.ok(s.endsWith('。'));
});

await check('清洗：太短视为失败', () => {
  assert.equal(cleanSummary('太短', { minChars: 40 }), '');
  assert.equal(cleanSummary('', {}), '');
});

await check('describeCompaction 人话', () => {
  assert.equal(describeCompaction(null), '未触发');
  assert.match(describeCompaction({ ok: true, skipped: 'below_threshold' }), /跳过/);
  assert.match(describeCompaction({ ok: false, reason: '模型调用失败' }), /失败/);
  assert.match(describeCompaction({ ok: true, compressed: 22, summaryChars: 120 }), /22 条/);
});

// ---------------------------------------------------------------------------
// 2. 迁移 v1 → v2
// ---------------------------------------------------------------------------
section('2 迁移');

await check('v1 老库能升级到最新（补 compacted 列）', () => {
  const file = path.join(tmpRoot, 'legacy.db');
  const raw = new DatabaseSync(file);
  raw.exec(MIGRATIONS[0].up);
  raw.exec('PRAGMA user_version = 1');
  raw.close();

  const db = openDb({ file });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_VERSION);
  const cols = db.prepare('PRAGMA table_info(chat)').all().map((c) => c.name);
  assert.ok(cols.includes('compacted_through_id'));
  assert.ok(cols.includes('compacted_at'));
  db.close();
});

// ---------------------------------------------------------------------------
// 3. 服务：压缩一次
// ---------------------------------------------------------------------------
section('3 压缩服务');

const env = makeEnv();
env.seed(30, { keywordAt: 1 });

await check('状态：未压缩条数与阈值', () => {
  const st = env.svc.memory.status(env.chat.id);
  assert.equal(st.uncompacted, 30);
  assert.equal(st.needsCompact, true);
  assert.equal(st.summary, '');
});

await check('压缩后摘要 / 切点 / 归档都正确', async () => {
  const res = await env.svc.memory.compact(env.chat.id);
  assert.equal(res.ok, true);
  assert.equal(res.compressed, 22, '30 - 8');
  assert.equal(res.kept, 8);
  assert.ok(res.summaryChars > 40);

  const chat = env.store.chats.getChat(env.chat.id);
  assert.equal(chat.summary, res.summary);
  assert.equal(chat.compacted_through_id, res.cutId);
  assert.ok(chat.compacted_at > 0);

  const st = env.svc.memory.status(env.chat.id);
  assert.equal(st.uncompacted, 8);
  assert.equal(st.counts.summary, 1);
});

await check('再次自动压缩：低于阈值就跳过', async () => {
  const res = await env.svc.memory.compact(env.chat.id);
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'below_threshold');
});

await check('force 但只剩最近 8 条：没有可压的', async () => {
  const res = await env.svc.memory.compact(env.chat.id, { force: true });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'not_enough_messages');
});

await check('压缩不动 locked_note / fact', async () => {
  env.svc.memory.add(env.chat.id, { kind: 'locked_note', content: '艾莉莎左手有旧伤，永不参与压缩。' });
  env.store.memories.upsertFact(env.chat.id, '舍监', '温特斯太太');

  env.seed(20);
  const res = await env.svc.memory.compact(env.chat.id, { force: true });
  assert.equal(res.ok, true);
  assert.ok(res.compressed > 0);

  const panel = env.svc.memory.panel(env.chat.id);
  assert.equal(panel.items.filter((i) => i.kind === 'locked_note').length, 1);
  assert.equal(panel.items.find((i) => i.kind === 'fact')?.content, '温特斯太太');
});

await check('消息一条都没删（只是不再进提示词）', () => {
  assert.equal(env.store.messages.countMessages(env.chat.id), 50);
});

await check('压缩后摘要进入提示词 memory 段', () => {
  const { prompt } = env.svc.prepare(env.chat.id, '继续');
  const seg = prompt.report.segments.find((s) => s.key === 'memory');
  assert.ok(seg.kept, '记忆段应在预算内');
  const chat = env.store.chats.getChat(env.chat.id);
  assert.ok(prompt.system.includes(chat.summary.slice(0, 20)));
});

await check('压缩后历史只取最近 N 条（不再全塞）', () => {
  const { prompt } = env.svc.prepare(env.chat.id, '继续');
  assert.ok(prompt.report.historyKept <= DEFAULT_SETTINGS.historyLimit);
});

await check('压缩后旧消息仍可被检索到', () => {
  const hits = env.store.search.searchMessages('钟楼', { chatId: env.chat.id });
  assert.equal(hits.length, 1);
});

// ---------------------------------------------------------------------------
// 4. 失败语义
// ---------------------------------------------------------------------------
section('4 失败不写坏');

await check('模型调用失败：摘要与切点都不动', async () => {
  const e = makeEnv({ complete: async () => { throw new Error('503 上游炸了'); } });
  e.seed(30);
  const before = e.store.chats.getChat(e.chat.id);
  const res = await e.svc.memory.compact(e.chat.id);
  assert.equal(res.ok, false);
  assert.match(res.reason, /模型调用失败/);
  const after = e.store.chats.getChat(e.chat.id);
  assert.equal(after.summary, before.summary);
  assert.equal(after.compacted_through_id, before.compacted_through_id);
  assert.equal(e.svc.memory.status(e.chat.id).counts.summary, 0);
});

await check('摘要太短：同样不落库', async () => {
  const e = makeEnv({ complete: async () => ({ text: '太短' }) });
  e.seed(30);
  const res = await e.svc.memory.compact(e.chat.id);
  assert.equal(res.ok, false);
  assert.match(res.reason, /摘要/);
  assert.equal(e.store.chats.getChat(e.chat.id).summary, '');
});

await check('并发调用只打一次模型', async () => {
  let calls = 0;
  const e = makeEnv({
    complete: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return { text: GOOD_SUMMARY };
    },
  });
  e.seed(30);
  const [a, b] = await Promise.all([
    e.svc.memory.compact(e.chat.id),
    e.svc.memory.compact(e.chat.id),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
});

await check('压缩失败不影响对话本身', async () => {
  const e = makeEnv({ complete: async () => { throw new Error('补抽/压缩模型挂了'); } });
  e.seed(30);
  const events = [];
  for await (const ev of e.svc.send({ chatId: e.chat.id, input: '我继续往前走。' })) events.push(ev.type);
  assert.ok(events.includes('done'));
  assert.equal(e.store.chats.getChat(e.chat.id).summary, '');
  await e.svc.memory.flush();
});

// ---------------------------------------------------------------------------
// 5. 100 轮模拟
// ---------------------------------------------------------------------------
section('5 100 轮模拟');

const big = makeEnv();
big.seed(100, { keywordAt: 3 });
big.svc.memory.add(big.chat.id, { kind: 'locked_note', content: '有一条必须永远记住的笔记。' });

await check('catchUp 把 100 条压到只剩最近 8 条', async () => {
  const rounds = await big.svc.memory.catchUp(big.chat.id);
  assert.ok(rounds.length >= 3, `应分多次压，实际 ${rounds.length}`);
  assert.ok(rounds.every((r) => r.ok));

  const st = big.svc.memory.status(big.chat.id);
  assert.ok(st.uncompacted <= st.keepRecent, `未压缩 ${st.uncompacted}`);
  assert.ok(st.summaryChars <= 600, `摘要 ${st.summaryChars} 字，超上限`);
  assert.ok(st.summaryChars >= 40);
});

await check('压缩轮次都留了归档（可追溯）', () => {
  const st = big.svc.memory.status(big.chat.id);
  assert.ok(st.counts.summary >= 3, `归档 ${st.counts.summary} 条`);
});

await check('锁定笔记在 100 轮后仍在提示词里', () => {
  const { prompt } = big.svc.prepare(big.chat.id, '继续');
  assert.ok(prompt.system.includes('有一条必须永远记住的笔记。'));
});

await check('100 轮后提示词仍在预算内且估算合理', () => {
  const { prompt } = big.svc.prepare(big.chat.id, '继续');
  assert.ok(prompt.report.used <= prompt.report.budget);
  assert.ok(prompt.report.historyKept <= DEFAULT_SETTINGS.historyLimit);
  const memorySeg = prompt.report.segments.find((s) => s.key === 'memory');
  assert.ok(memorySeg.tokens > 0 && memorySeg.kept);
});

await check('最早的消息仍可检索（记忆没被抹掉）', () => {
  const hits = big.store.search.searchMessages('钟楼', { chatId: big.chat.id });
  assert.equal(hits.length, 1);
});

await check('send() 之后自动压缩被触发', async () => {
  const e = makeEnv();
  // 会话级设置：6 条就压，保留 2 条
  e.store.chats.updateChat(e.chat.id, {
    settings: { memoryThreshold: 6, memoryKeepRecent: 2 },
  });
  e.seed(5);
  assert.equal(e.svc.memory.status(e.chat.id).needsCompact, false, '5 条还没到阈值');

  for await (const _ of e.svc.send({ chatId: e.chat.id, input: '再说一句。' })) { /* 消费 */ }
  await e.svc.memory.flush();

  const st = e.svc.memory.status(e.chat.id);
  assert.ok(st.summary, 'send 收尾应触发压缩');
  assert.ok(st.uncompacted <= 2, `未压缩 ${st.uncompacted}`);
});

await check('关闭自动压缩后 send 不压', async () => {
  const e = makeEnv();
  e.store.chats.updateChat(e.chat.id, {
    settings: { memory: false, memoryThreshold: 6, memoryKeepRecent: 2 },
  });
  e.seed(6);
  for await (const _ of e.svc.send({ chatId: e.chat.id, input: '再说一句。' })) { /* 消费 */ }
  await e.svc.memory.flush();
  assert.equal(e.svc.memory.status(e.chat.id).summary, '');
});

// ---------------------------------------------------------------------------
// 6. HTTP
// ---------------------------------------------------------------------------
section('6 HTTP');

const httpEnv = makeEnv();
httpEnv.seed(30, { keywordAt: 2 });
const { server, url } = await start({ port: 0, library: httpEnv.library, chatService: httpEnv.svc });

const j = async (path, opts) => {
  const res = await fetch(`${url}${path}`, opts);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
};
const json = (body) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

await check('GET /api/chats/:id/memories', async () => {
  const { status, body } = await j(`/api/chats/${httpEnv.chat.id}/memories`);
  assert.equal(status, 200);
  assert.equal(body.uncompacted, 30);
  assert.equal(body.needsCompact, true);
  assert.ok(Array.isArray(body.items));
  assert.deepEqual(body.kinds.includes('locked_note'), true);
});

await check('POST 新增锁定笔记', async () => {
  const { status, body } = await j(`/api/chats/${httpEnv.chat.id}/memories`, {
    method: 'POST', ...json({ kind: 'locked_note', content: '她怕火。', pinned: true }),
  });
  assert.equal(status, 201);
  assert.equal(body.kind, 'locked_note');
  assert.equal(body.pinned, true);
});

await check('POST 非法 kind → 400', async () => {
  const { status } = await j(`/api/chats/${httpEnv.chat.id}/memories`, {
    method: 'POST', ...json({ kind: 'summary', content: 'x' }),
  });
  assert.equal(status, 400);
});

await check('PATCH 改内容 / 取消钉住', async () => {
  const list = (await j(`/api/chats/${httpEnv.chat.id}/memories`)).body;
  const note = list.items.find((i) => i.kind === 'locked_note');
  const { status, body } = await j(`/api/memories/${note.id}`, {
    method: 'PATCH', ...json({ content: '她怕火，也怕水。', pinned: false }),
  });
  assert.equal(status, 200);
  assert.equal(body.content, '她怕火，也怕水。');
  assert.equal(body.pinned, false);
});

await check('DELETE 记忆', async () => {
  const list = (await j(`/api/chats/${httpEnv.chat.id}/memories`)).body;
  const note = list.items.find((i) => i.kind === 'locked_note');
  const del = await j(`/api/memories/${note.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const after = (await j(`/api/chats/${httpEnv.chat.id}/memories`)).body;
  assert.equal(after.items.filter((i) => i.kind === 'locked_note').length, 0);
});

await check('POST /compact 手动压缩', async () => {
  const { status, body } = await j(`/api/chats/${httpEnv.chat.id}/compact`, {
    method: 'POST', ...json({ force: true }),
  });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.compressed > 0);
  assert.ok(body.status.summary);
});

await check('压缩后详情带 memory 状态', async () => {
  const { body } = await j(`/api/chats/${httpEnv.chat.id}`);
  assert.ok(body.memory);
  assert.ok(body.memory.summaryChars > 0);
  assert.equal(body.memory.uncompacted, 8);
});

await check('未知会话 404', async () => {
  const { status } = await j('/api/chats/nope/memories');
  assert.equal(status, 404);
});

await check('关服务', async () => {
  await new Promise((r) => server.close(r));
});

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
console.log(`\n${'─'.repeat(50)}`);
if (failures.length) {
  console.log(`FAILED  ${failures.length} 项失败 / 共 ${pass + failures.length} 项`);
  for (const f of failures) {
    console.log(`  [${f.section}] ${f.label}\n    ${f.err.stack.split('\n').slice(0, 4).join('\n    ')}`);
  }
  process.exitCode = 1;
} else {
  console.log(`OK  ${pass} 项全部通过`);
}

if (!failures.length) {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
} else {
  console.log(`\n临时库保留在: ${tmpRoot}`);
}
