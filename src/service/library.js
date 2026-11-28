// 卡库（service 层）：把 core 的纯字节能力接到文件系统 + 数据库上。
//
// 职责边界：
//   core/cardio.js  字节 → {卡, 头像}
//   store/*         卡 → 数据库行
//   service/library 文件 → 数据库 → 文件（头像、导出件）
// 头像单独存文件而不是塞进 SQLite：卡可能有几 MB 立绘，放 BLOB 会让备份和列表查询都变慢。
import fs from 'node:fs';
import path from 'node:path';

import { openStore } from '../store/index.js';
import { newId } from '../store/db.js';
import * as chars from '../store/characters.js';
import * as chats from '../store/chats.js';
import { importBuffer, exportBuffer, filenameFor } from '../core/cardio.js';
import { normalizeCard, cardSummary, cardName, validateCard, mergeCard } from '../core/card.js';
import {
  SECTION_DEFS, readSections, writeSections, sectionStats, writeWidget,
} from '../core/sections.js';
import { writeCharacterBook } from '../core/lorebook.js';
import { listPresets, applyPreset as applyCardPreset } from '../core/presets.js';
import { extractExpressionMap, normalizeEmotionName } from '../core/expressions.js';
import { unpackCharx } from '../core/charx.js';

export const DEFAULT_DATA_DIR = path.join(import.meta.dirname, '..', '..', 'data');
export const ASSET_URL_PREFIX = '/assets/';

const EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

/** 头像落盘：assets/<id>.<ext>，库里只存相对路径。 */
function writeAvatar(dataDir, id, avatar) {
  const ext = (avatar.ext || 'png').toLowerCase().replace('jpeg', 'jpg');
  const rel = `assets/${id}.${ext}`;
  fs.mkdirSync(path.join(dataDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, rel), avatar.data);
  return rel;
}

function removeAvatar(dataDir, relPath) {
  if (!relPath) return false;
  const abs = path.resolve(dataDir, relPath);
  if (!abs.startsWith(path.resolve(dataDir) + path.sep)) return false;   // 别删到库外面
  try {
    fs.unlinkSync(abs);
    return true;
  } catch {
    return false;
  }
}

export class Library {
  constructor({ store, dataDir = DEFAULT_DATA_DIR } = {}) {
    // 数据库跟着 dataDir 走：只改 CAVEDUCK_DATA 就该是一个完全隔离的实例。
    // 早期版本这里写的是 openStore()，它用的是模块级的 DEFAULT_DB_PATH ——
    // 结果是「换了个卡库目录，却还在读写真实数据库」，跑测试时非常危险。
    // CAVEDUCK_DB 仍然最高优先（想显式指一个库文件时用它）。
    this.store = store ?? openStore({ file: process.env.CAVEDUCK_DB || path.join(dataDir, 'platform.db') });
    this.dataDir = dataDir;
    this.assetsDir = path.join(dataDir, 'assets');
    fs.mkdirSync(this.assetsDir, { recursive: true });
  }

  static open(opts = {}) {
    return new Library(opts);
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------
  list({ q } = {}) {
    return chars.listCharacters(this.store.db, { q }).map((row) => this.decorate(row));
  }

  get(id) {
    const row = chars.getCharacter(this.store.db, id);
    return row ? this.decorate(row) : null;
  }

  /** id → 精确名 → 唯一子串。重名/多命中就返回 null（让调用方列候选，不要瞎猜）。 */
  findByRef(ref) {
    if (!ref) return null;
    const direct = this.get(ref);
    if (direct) return direct;
    const items = this.list({ q: ref });
    const exact = items.find((r) => r.name === ref || r.nickname === ref);
    if (exact) return exact;
    return items.length === 1 ? items[0] : null;
  }

  /** 子串命中的候选（CLI 报「找到多张」时用）。 */
  candidates(ref) {
    return this.list({ q: ref });
  }

  decorate(row) {
    const card = row.card ?? {};
    return {
      id: row.id,
      name: row.name,
      nickname: row.nickname,
      tags: row.tags ?? [],
      worldId: row.world_id,
      chatCount: row.chat_count ?? this.chatCount(row.id),
      avatarPath: row.avatar_path,
      avatarUrl: row.avatar_path ? `${ASSET_URL_PREFIX}${path.basename(row.avatar_path)}` : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      summary: cardSummary(card),
    };
  }

  chatCount(id) {
    return chats.listChats(this.store.db, { characterId: id }).length;
  }

  /** 详情：卡 + 校验结果（前端详情页直接显示问题，不用自己算）。 */
  detail(id) {
    const row = this.get(id);
    if (!row) return null;
    const character = chars.getCharacter(this.store.db, id);
    const check = validateCard(character.card);
    return {
      ...row,
      card: character.card,
      check,
      expressions: extractExpressionMap(character.card),
      voice: character.card?.data?.extensions?.caveduck?.voice ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // 写入
  // -------------------------------------------------------------------------
  /** 新建空卡（可选附带 worldId 与头像字节）。 */
  create({ name = '未命名', card, worldId = null, avatar = null } = {}) {
    const c = card ? normalizeCard(card, { defaultName: name }).card : undefined;
    const id = newId();
    const avatarPath = avatar?.data ? writeAvatar(this.dataDir, id, avatar) : null;
    const row = chars.createCharacter(this.store.db, {
      id,
      name,
      card: c,
      worldId,
      avatarPath,
    });
    return this.detail(row.id);
  }

  importBytes(buf, { filename = '', name } = {}) {
    const result = importBuffer(buf, { filename, defaultName: name || '未命名' });
    const id = newId();
    const avatarPath = result.avatar ? writeAvatar(this.dataDir, id, result.avatar) : null;
    const card = result.card;

    // 从 .charx 解出情绪/表情差分资产落盘，登记成可直连 URL
    if (result.format === 'charx') {
      try {
        const pack = unpackCharx(buf);
        const exprAssets = [];
        for (const [assetName, data] of pack.files) {
          const hit = /(?:^|\/)(?:expressions?|emotions?)\/([^/]+)\.(png|jpe?g|webp|gif|avif)$/i.exec(assetName);
          if (!hit) continue;
          const emo = normalizeEmotionName(hit[1]);
          if (!emo) continue;
          const ext = hit[2].toLowerCase().replace('jpeg', 'jpg');
          const rel = this.saveAsset(`expressions/${id}`, emo, { data, ext });
          exprAssets.push({ type: 'emotion', name: emo, uri: `/assets/${rel.replace(/^assets\//, '')}`, ext });
        }
        if (exprAssets.length) {
          const rest = (card.data.assets ?? []).filter((a) => !['emotion', 'expression', 'x_expression', 'sprite'].includes(String(a?.type ?? '').toLowerCase()));
          card.data.assets = [...rest, ...exprAssets];
        }
      } catch { /* 表情拆解不影响主卡入库 */ }
    }

    const name2 = name || cardName(card, '未命名');
    const row = chars.createCharacter(this.store.db, {
      id,
      name: name2,
      nickname: card.data.nickname ?? '',
      card,
      avatarPath,
      tags: card.data.tags ?? [],
    });
    return {
      character: this.detail(row.id),
      format: result.format,
      sourceSpec: result.sourceSpec,
      warnings: result.warnings,
      extra: result.extra,
    };
  }

  /** 将上传的图像或表情资源存入 data/assets/<subdir>/。 */
  saveAsset(subdir = 'uploads', basename = '', { data, ext = 'png' } = {}) {
    if (!Buffer.isBuffer(data) || !data.length) throw Object.assign(new Error('资源文件为空'), { status: 400 });
    const cleanSub = String(subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.\./g, '');
    const cleanBase = String(basename || newId()).replace(/[^a-zA-Z0-9_.-]/g, '_');
    const cleanExt = String(ext || 'png').toLowerCase().replace(/[^a-z0-9]/g, '').replace('jpeg', 'jpg') || 'png';
    const rel = `assets/${cleanSub}/${cleanBase}.${cleanExt}`;
    const abs = path.resolve(this.dataDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
    return rel;
  }

  /** 读取/上传/删除角色表情差分图 + 音色绑定。 */
  listExpressions(id) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    return extractExpressionMap(row.card);
  }

  setExpression(id, emotion, { data, ext = 'png' } = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const emo = normalizeEmotionName(emotion);
    if (!emo) throw Object.assign(new Error('请指定有效的情绪标签（如 happy / sad / shy）'), { status: 400 });
    const rel = this.saveAsset(`expressions/${id}`, emo, { data, ext });
    const url = `/assets/${rel.replace(/^assets\//, '')}`;
    const card = structuredClone(row.card);
    card.data = card.data ?? {};
    const assets = Array.isArray(card.data.assets) ? card.data.assets.filter((a) => !(String(a?.type ?? '').toLowerCase() === 'emotion' && normalizeEmotionName(a?.name) === emo)) : [];
    assets.push({ type: 'emotion', name: emo, uri: url, ext });
    card.data.assets = assets;
    card.data.extensions = card.data.extensions ?? {};
    card.data.extensions.caveduck = card.data.extensions.caveduck ?? {};
    card.data.extensions.caveduck.expressions = {
      ...(card.data.extensions.caveduck.expressions ?? {}),
      [emo]: url,
    };
    chars.updateCharacter(this.store.db, id, { card });
    return this.listExpressions(id);
  }

  deleteExpression(id, emotion) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const emo = normalizeEmotionName(emotion);
    const card = structuredClone(row.card);
    if (Array.isArray(card.data?.assets)) {
      card.data.assets = card.data.assets.filter((a) => !(String(a?.type ?? '').toLowerCase() === 'emotion' && normalizeEmotionName(a?.name) === emo));
    }
    if (card.data?.extensions?.caveduck?.expressions) {
      delete card.data.extensions.caveduck.expressions[emo];
    }
    chars.updateCharacter(this.store.db, id, { card });
    return this.listExpressions(id);
  }

  updateVoice(id, voice = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const card = structuredClone(row.card);
    card.data = card.data ?? {};
    card.data.extensions = card.data.extensions ?? {};
    card.data.extensions.caveduck = card.data.extensions.caveduck ?? {};
    card.data.extensions.caveduck.voice = {
      provider: String(voice.provider ?? '').trim(),
      voice: String(voice.voice ?? '').trim(),
      speed: Number.isFinite(Number(voice.speed)) ? Number(voice.speed) : 1.0,
      pitch: Number.isFinite(Number(voice.pitch)) ? Number(voice.pitch) : 1.0,
      lang: String(voice.lang ?? '').trim(),
    };
    chars.updateCharacter(this.store.db, id, { card });
    return this.editor(id);
  }

  importFile(file, opts = {}) {
    const buf = fs.readFileSync(file);
    return this.importBytes(buf, { filename: path.basename(file), ...opts });
  }

  update(id, patch = {}) {
    const cur = chars.getCharacter(this.store.db, id);
    if (!cur) return null;
    const nextCard = patch.card ? mergeCard(cur.card, patch.card) : undefined;
    const row = chars.updateCharacter(this.store.db, id, {
      ...patch,
      ...(nextCard ? { card: nextCard, name: patch.name ?? cardName(nextCard, cur.name) } : {}),
    });
    return row ? this.detail(id) : null;
  }

  /** 编辑器要的全部素材：12 段定义与取值、状态栏配置、基础字段。 */
  editor(id) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const card = row.card ?? {};
    const widget = card?.data?.extensions?.widget ?? null;
    return {
      id: row.id,
      name: row.name,
      nickname: row.nickname,
      tags: row.tags ?? [],
      worldId: row.world_id ?? null,
      avatarUrl: row.avatar_path ? `${ASSET_URL_PREFIX}${path.basename(row.avatar_path)}` : null,
      defs: SECTION_DEFS,
      sections: readSections(card),
      stats: sectionStats(card),
      widget: widget ? JSON.parse(JSON.stringify(widget)) : null,
      book: card?.data?.character_book ? JSON.parse(JSON.stringify(card.data.character_book)) : null,
      alternateGreetings: Array.isArray(card?.data?.alternate_greetings) ? [...card.data.alternate_greetings] : [],
      expressions: extractExpressionMap(card),
      voice: card?.data?.extensions?.caveduck?.voice ?? {},
      presets: listPresets(),
      worlds: chars.listWorlds(this.store.db).map((w) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        loreCount: Array.isArray(w.lorebook?.entries) ? w.lorebook.entries.length : 0,
      })),
      summary: cardSummary(card),
      // 提示词里会真正出现在「角色」段里的几个大口袋字段，编辑器也让人改
      fields: {
        description: card?.data?.description ?? '',
        personality: card?.data?.personality ?? '',
        scenario: card?.data?.scenario ?? '',
        first_mes: card?.data?.first_mes ?? '',
        mes_example: card?.data?.mes_example ?? '',
      },
    };
  }

  /** 保存 12 段（局部合并）。 */
  updateSections(id, patch = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const nextCard = writeSections(row.card, patch);
    chars.updateCharacter(this.store.db, id, {
      card: nextCard,
      name: cardName(nextCard, row.name),
      tags: nextCard?.data?.tags ?? row.tags ?? [],
    });
    return this.editor(id);
  }

  /** 保存状态栏配置（模板 / labels / 字段表 / 说明）。 */
  updateWidget(id, input = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const nextCard = writeWidget(row.card, input);
    chars.updateCharacter(this.store.db, id, { card: nextCard });
    return this.editor(id);
  }

  /** 保存几个大口袋字段（description / personality / scenario / first_mes / mes_example / alternate_greetings）。 */
  updateFields(id, patch = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const allowed = ['description', 'personality', 'scenario', 'first_mes', 'mes_example'];
    const cardPatch = {};
    for (const k of allowed) if (patch[k] !== undefined) cardPatch[k] = String(patch[k] ?? '');
    if (patch.alternate_greetings !== undefined) {
      cardPatch.alternate_greetings = Array.isArray(patch.alternate_greetings)
        ? patch.alternate_greetings.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [];
    }
    if (patch.name !== undefined && String(patch.name).trim()) cardPatch.name = String(patch.name).trim();
    const nextCard = mergeCard(row.card, cardPatch);
    chars.updateCharacter(this.store.db, id, { card: nextCard, name: cardName(nextCard, row.name) });
    return this.editor(id);
  }

  /** 保存角色自带世界书（character_book）。 */
  updateBook(id, entries = [], { name = '' } = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const nextCard = writeCharacterBook(row.card, entries, { name });
    chars.updateCharacter(this.store.db, id, { card: nextCard });
    return this.editor(id);
  }

  /** 保存多个开场白（first_mes + alternate_greetings）。 */
  updateGreetings(id, { first_mes, alternate_greetings } = {}) {
    return this.updateFields(id, {
      ...(first_mes !== undefined ? { first_mes } : {}),
      ...(alternate_greetings !== undefined ? { alternate_greetings } : {}),
    });
  }

  /** 一键套用预设（dzmm / caveduck / sillytavern）。 */
  applyPreset(id, presetId, { overwrite = false } = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const nextCard = applyCardPreset(row.card, presetId, { overwrite, name: row.name });
    chars.updateCharacter(this.store.db, id, { card: nextCard, name: cardName(nextCard, row.name) });
    return this.editor(id);
  }

  listWorlds() {
    return chars.listWorlds(this.store.db);
  }

  getWorld(id) {
    return chars.getWorld(this.store.db, id);
  }

  createWorld(input = {}) {
    return chars.createWorld(this.store.db, input);
  }

  updateWorld(id, patch = {}) {
    return chars.updateWorld(this.store.db, id, patch);
  }

  deleteWorld(id) {
    return chars.deleteWorld(this.store.db, id);
  }

  listPersonals() {
    return chars.listPersonals(this.store.db);
  }

  getPersonal(id) {
    return chars.getPersonal(this.store.db, id);
  }

  createPersonal(input = {}) {
    return chars.createPersonal(this.store.db, input);
  }

  updatePersonal(id, patch = {}) {
    return chars.updatePersonal(this.store.db, id, patch);
  }

  deletePersonal(id) {
    return chars.deletePersonal(this.store.db, id);
  }

  /** 复制一张卡（连同头像文件另存一份）。 */  duplicate(id) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const newCardId = newId();
    const avatar = row.avatar_path ? this.readAvatar(row.avatar_path) : null;
    const avatarPath = avatar
      ? writeAvatar(this.dataDir, newCardId, { data: avatar, ext: path.extname(row.avatar_path).slice(1) || 'png' })
      : null;
    const baseName = cardName(row.card, row.name || '未命名');
    const card = { ...row.card, data: { ...row.card.data, name: `${baseName} 副本` } };
    chars.createCharacter(this.store.db, {
      id: newCardId,
      name: card.data.name,
      nickname: row.nickname,
      card,
      avatarPath,
      tags: row.tags ?? [],
    });
    return this.detail(newCardId);
  }

  remove(id) {
    const cur = chars.getCharacter(this.store.db, id);
    if (!cur) return false;
    const ok = chars.deleteCharacter(this.store.db, id);
    if (ok) removeAvatar(this.dataDir, cur.avatar_path);
    return ok;
  }

  // -------------------------------------------------------------------------
  // 导出
  // -------------------------------------------------------------------------
  export(id, { format = 'png', spec = 'v3' } = {}) {
    const row = chars.getCharacter(this.store.db, id);
    if (!row) return null;
    const avatar = row.avatar_path ? this.readAvatar(row.avatar_path) : null;
    const out = exportBuffer(row.card, { format, spec, avatar });
    const filename = out.filename || filenameFor(row.card, out.ext);
    return { ...out, filename };
  }

  readAvatar(relPath) {
    try {
      return fs.readFileSync(path.resolve(this.dataDir, relPath));
    } catch {
      return null;
    }
  }

  avatarFile(relPath) {
    if (!relPath) return null;
    const abs = path.resolve(this.dataDir, relPath);
    if (!abs.startsWith(path.resolve(this.dataDir) + path.sep)) return null;
    if (!fs.existsSync(abs)) return null;
    const ext = path.extname(abs).slice(1).toLowerCase();
    return { file: abs, mime: EXT_MIME[ext] ?? 'application/octet-stream' };
  }

  close() {
    this.store.close();
  }
}

export function openLibrary(opts = {}) {
  return Library.open(opts);
}
