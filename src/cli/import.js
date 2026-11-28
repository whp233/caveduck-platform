// 命令行：导入 / 列表 / 详情 / 导出 / 删除。给「不想开浏览器」的场景用。
//
//   node src/cli/import.js 卡.png 卡2.charx 卡3.json
//   node src/cli/import.js --list
//   node src/cli/import.js --show 迷雾山庄
//   node src/cli/import.js --export 迷雾山庄 --format charx --out ./
//   node src/cli/import.js --delete 迷雾山庄
//
// 卡可以按 id 或名字引用（名字要唯一，重名时用 id）。
import fs from 'node:fs';
import path from 'node:path';

import { openLibrary } from '../service/library.js';
import { DeriveService } from '../service/derive.js';
import { PlatformPuller } from '../service/puller.js';
import { importCaveduckTurns } from '../service/logImport.js';
import * as chats from '../store/chats.js';
import { CardImportError } from '../core/cardio.js';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(`--${name}`);

const library = openLibrary({
  dataDir: process.env.CAVEDUCK_DATA || undefined,
});

function fmtSize(n) {
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}M` : n > 1024 ? `${(n / 1024).toFixed(0)}K` : `${n}B`;
}

/** 解析「id / 名字」：找不到或命中多张就列候选，不猜。 */
function resolve(ref) {
  const hit = library.findByRef(ref);
  if (hit) return hit;
  const cands = library.candidates(ref);
  if (!cands.length) {
    console.error(`找不到卡：${ref}`);
    process.exitCode = 1;
    return null;
  }
  console.error(`「${ref}」命中 ${cands.length} 张，写得更具体或用 id：`);
  for (const c of cands) console.error(`  ${c.name}  id=${c.id}`);
  process.exitCode = 1;
  return null;
}

function printList() {
  const items = library.list();
  if (!items.length) {
    console.log('卡库是空的。导入：node src/cli/import.js 某张卡.png');
    return;
  }
  console.log(`${items.length} 张卡：`);
  for (const it of items) {
    const s = it.summary;
    console.log(`  ${it.name}`);
    console.log(`    id=${it.id}  标签=${s.tags.join('/') || '-'}  文本=${s.chars}字  开场=${s.greetingCount + 1}  会话=${it.chatCount}`);
    console.log(`    头像=${it.avatarUrl ?? '-'}  spec=${s.spec}`);
  }
}

function printDetail(ref) {
  const hit = resolve(ref);
  if (!hit) return;
  const d = library.detail(hit.id);
  const s = d.summary;
  console.log(`# ${d.name}`);
  console.log(`id: ${d.id}`);
  console.log(`spec: ${s.spec}  标签: ${s.tags.join(', ') || '-'}  世界: ${d.worldId ?? '-'}`);
  console.log(`文本: ${s.chars} 字  开场白: ${s.greetingCount + 1}  世界书条目: ${s.bookEntries}  资源: ${s.assetCount}`);
  console.log(`头像: ${d.avatarUrl ?? '-'}`);
  console.log('\n各段字数:');
  for (const [k, v] of Object.entries(s.sections)) if (v) console.log(`  ${k.padEnd(28)} ${v}`);
  if (d.check.warnings.length) {
    console.log('\n提示:');
    for (const w of d.check.warnings) console.log(`  - ${w}`);
  }
}

function importFiles(files) {
  let ok = 0;
  for (const f of files) {
    try {
      const out = library.importFile(f);
      ok++;
      const s = out.character.summary;
      console.log(`导入 ${path.basename(f)} → ${out.character.name}`);
      console.log(`  格式=${out.format} 源spec=${out.sourceSpec} 文本=${s.chars}字 标签=${s.tags.join('/') || '-'}`);
      for (const w of out.warnings) console.log(`  提示: ${w}`);
    } catch (err) {
      process.exitCode = 1;
      if (err instanceof CardImportError) {
        console.error(`失败 ${path.basename(f)}：${err.message}`);
        for (const i of err.issues) console.error(`  - ${i}`);
      } else {
        console.error(`失败 ${path.basename(f)}：${err.message}`);
      }
    }
  }
  if (files.length > 1) console.log(`\n完成 ${ok}/${files.length}`);
}

function exportCard(ref, format) {
  const hit = resolve(ref);
  if (!hit) return;
  const out = library.export(hit.id, { format, spec: has('v2') ? 'v2' : 'v3' });
  const dir = flag('out') || '.';
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, out.filename);
  fs.writeFileSync(file, out.data);
  console.log(`导出 ${hit.name} → ${file} (${fmtSize(out.data.length)}, ${out.mime})`);
  if (out.dropped.length) console.log(`  有损字段: ${out.dropped.join(', ')}`);
}

function deleteCard(ref) {
  const hit = resolve(ref);
  if (!hit) return;
  library.remove(hit.id);
  console.log(`已删除 ${hit.name}（${hit.id}）`);
}

async function deriveFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    console.error(`找不到文件：${filePath}`);
    process.exitCode = 1;
    return;
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const svc = new DeriveService({ library, dataDir: library.dataDir, demo: has('fake') });
  const res = await svc.derive({
    input: raw,
    filename: path.basename(filePath),
    format: flag('format') || 'auto',
    name: flag('name') || '',
    useLlm: has('no-llm') ? 'never' : 'auto',
    presetId: flag('preset') || undefined,
    save: has('save'),
  });
  if (has('json')) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`解析来源: ${res.sourceFormat}  角色: ${res.card.data.name}  世界书: ${res.loreCount} 条  对话轮: ${res.transcriptCount}  状态轨迹: ${res.stateTrajectory.length}`);
  console.log(`12段已填: ${res.stats.filter((s) => s.filled).length}/12  LLM归纳: ${res.usedLlm ? '是' : '否'}`);
  for (const w of res.warnings) console.log(`  提示: ${w}`);
  if (res.character) console.log(`已入库: id=${res.character.id}`);
}

async function pullFromRemote(target) {
  const svc = new DeriveService({ library, dataDir: library.dataDir, demo: has('fake') });
  const puller = new PlatformPuller({ library, deriveService: svc });
  const cookieFile = flag('cookie-file');
  const cookie = cookieFile ? fs.readFileSync(cookieFile, 'utf8').trim() : (flag('cookie') || process.env.PLATFORM_COOKIE || '');
  const token = flag('token') || process.env.PLATFORM_TOKEN || '';
  const res = await puller.pull({
    target,
    platform: flag('platform') || 'auto',
    cookie,
    token,
    prefill: has('prefill'),
    name: flag('name') || '',
    useLlm: has('no-llm') ? 'never' : 'auto',
    presetId: flag('preset') || undefined,
    save: has('save'),
    importPersona: !has('no-persona'),
    includeMedia: !has('no-media'),
  });
  if (has('json')) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`平台拉取: ${res.platform}/${res.targetKind} (${res.sourceFormat})  角色: ${res.card.data.name}`);
  console.log(`开场白: ${res.greetingCount + 1}  世界书: ${res.loreCount} 条  JSX组件: ${res.jsxComponents?.length ?? 0}`);
  for (const w of res.warnings) console.log(`  提示: ${w}`);
  if (res.importedPersonas?.length) console.log(`导入推荐人设: ${res.importedPersonas.map((p) => p.name).join(', ')}`);
  if (res.character) console.log(`已入库: id=${res.character.id}`);

  // 一键连历史：只有 Caveduck 个人会话有 chatlogs
  if (has('with-logs') && res.character && res.platform === 'caveduck' && res.sessionId) {
    try {
      const pulled = await puller.pullChatlogs({ sessionId: res.sessionId, cookie, token });
      const chat = chats.createChat(library.store.db, {
        characterId: res.character.id,
        title: `Caveduck 导入 · ${res.card.data.name}`,
      });
      const out = importCaveduckTurns({
        db: library.store.db,
        chatId: chat.id,
        turns: pulled.turns,
        latest: pulled.latest,
      });
      console.log(`已搬历史: ${out.turns} 轮 / ${out.messages} 条消息  chatId=${chat.id}`);
    } catch (err) {
      console.error(`历史搬运失败（卡已入库）：${err.message}`);
      process.exitCode = 1;
    }
  } else if (has('with-logs')) {
    console.log('  提示: --with-logs 只对 Caveduck 个人会话有效（目标是公开卡时没有 sessionId）');
  }
}

const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));

if (has('list')) printList();
else if (has('show')) printDetail(flag('show'));
else if (has('export')) exportCard(flag('export'), flag('format') || 'png');
else if (has('delete')) deleteCard(flag('delete'));
else if (has('derive')) await deriveFromFile(flag('derive'));
else if (has('pull')) await pullFromRemote(flag('pull'));
else if (files.length) importFiles(files);
else {
  console.log('用法: node src/cli/import.js <卡文件...> | --pull <URL|UUID> [--platform caveduck|eden|dzmm] [--save] [--no-media] [--with-logs] | --derive <记录/文本> [--save] | --list | --show <id|名字> | --export <id|名字> [--format png|charx|json] | --delete <id|名字>');
}

library.close();
