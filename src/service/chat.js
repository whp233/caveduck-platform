// 对话服务：一次请求的完整生命周期（组装 → 调用 → 落库 → 事件流）。
//
// 事件契约（供 SSE 直接转发）：
//   {type:'user', message}      已落的用户消息
//   {type:'prompt', report}     本轮提示词预算报告（检查器用，前端可忽略）
//   {type:'delta', text}        正文增量
//   {type:'reasoning', text}    推理增量
//   {type:'usage', usage}       服务端用量
//   {type:'message', message}   落的助手消息（可能为 null：一个字都没出）
//   {type:'error', message}     出错（已落已生成的部分）
//   {type:'done', aborted}      结束
//
// 中断语义：客户端断开 → AbortSignal → 已生成的部分照样入库（meta.aborted=true），
// 因为「写了一半的回复」比「什么都没有」对用户更有用。
import * as chats from '../store/chats.js';
import * as chars from '../store/characters.js';
import * as messages from '../store/messages.js';
import * as memories from '../store/memories.js';
import * as search from '../store/search.js';
import * as extras from '../store/extras.js';
import { withTx } from '../store/db.js';
import { buildPrompt, DEFAULT_RULES } from '../core/prompt.js';
import { normalizeRegexRules, dedupeRegexRules, applyRegexRules } from '../core/regex.js';
import { matchLorebook, mergeLoreHits, LOREBOOK_DEFAULTS } from '../core/lorebook.js';
import { buildKnobDirectives, normalizeKnobs, KNOB_CATALOG } from '../core/knobs.js';
import { resolveBuiltinPreset } from '../core/promptPresets.js';
import { buildGroupSelectMessages, parseGroupSelection, selectGroupSpeakers } from '../core/group.js';
import {
  extractExpressionMap, extractMood, buildExpressionDirective,
  extractSceneMediaList, buildSceneImagesDirective, extractSceneImages,
} from '../core/expressions.js';
import { classifyError, decideRetry } from '../core/retry.js';
import { scrubLoneSurrogates } from '../core/text.js';
import {
  widgetSpec, splitState, mergeState, buildStateProtocol,
  buildExtractMessages, parseExtractResult, stateSummary,
} from '../core/state.js';
import { getProvider } from '../providers/index.js';
import { loadSettings, runtimeSettings, mergeSettings, normalizeSettingsPatch, resolveAuxSettings } from './settings.js';
import { MemoryService } from './memory.js';
import { VectorService } from './vector.js';
import { DecisionService } from './decision.js';
import { DirectorService } from './director.js';
import { TranslateService } from './translate.js';
import { ImageService } from './image.js';
import { TtsService } from './tts.js';
import { McpClientService } from './mcp.js';
import { PluginService } from './plugins.js';
import { ToolService } from './tools.js';
import { rrfFuse } from '../core/vector.js';

function publicMessage(m, memberAvatars = null) {
  if (!m) return null;
  const charId = m.character_id ?? null;
  const avatarPath = charId && memberAvatars ? memberAvatars.get(charId) : null;
  return {
    id: m.id,
    chatId: m.chat_id,
    role: m.role,
    characterId: charId,
    speakerName: m.speaker_name ?? '',
    speakerAvatarUrl: avatarPath ? `/assets/${avatarPath.split('/').pop()}` : null,
    body: m.body,
    raw: m.raw,
    statePatch: m.state_patch,
    meta: m.meta,
    createdAt: m.created_at,
  };
}

/** SSE 里带的召回摘要：前端可不理，提示词检查器与调试用得上。 */
function retrievalInfo(retrieval) {
  if (!retrieval) return null;
  const plan = retrieval.plan ?? null;
  return {
    note: retrieval.note ?? '',
    queries: retrieval.queries ?? [],
    hits: Array.isArray(retrieval.hits) ? retrieval.hits.length : 0,
    mode: plan?.mode ?? null,
    needMemory: plan?.needMemory ?? null,
    ooc: plan?.ooc ?? null,
    intent: plan?.intent ?? null,
    confidence: plan?.confidence ?? null,
  };
}

function memoryForPrompt(db, chat, chatId) {
  const bundle = memories.memoryBundle(db, chatId);
  const states = bundle.characterStates.map((r) => ({
    name: r.meta?.name ?? r.meta_json?.name ?? '',
    content: r.content,
  }));
  const facts = Object.entries(bundle.facts ?? {}).map(([key, content]) => ({ key, content }));
  return {
    summary: chat.summary ?? '',
    locked: bundle.lockedNotes ?? [],
    keyMoments: (bundle.keyMoments ?? [])
      .slice()
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (a.created_at - b.created_at))
      .slice(-16)
      .map((m) => m.content)
      .filter(Boolean),
    facts: (bundle.factList?.length
      ? bundle.factList.map((f) => ({ key: f.key, content: f.content }))
      : facts),
    states,
  };
}

export class ChatService {
  /**
   * @param {{library: import('./library.js').Library, dataDir?:string,
   *          settings?:object, provider?:{stream:Function, complete:Function},
   *          demo?:boolean}} opts
   */
  constructor({ library, dataDir, settings, provider, demo = false } = {}) {
    if (!library) throw new Error('ChatService 需要 library');
    this.library = library;
    this.dataDir = dataDir ?? library.dataDir;
    this._settings = settings ?? null;
    this._provider = provider ?? null;
    this.demo = demo;
    // 记忆压缩器持有本服务（用它的 db / provider / runtime 设置），不反向持有
    this.memory = new MemoryService(this);
    // M11：向量召回与决策规划。都允许失败，失败时 prepare 退回 FTS。
    this.vectors = new VectorService(this);
    this.decisions = new DecisionService(this);
    // M15：导演层 / 翻译 / 生图 / TTS / MCP / 插件与工具调用
    this.director = new DirectorService(this);
    this.translate = new TranslateService(this);
    this.images = new ImageService({ dataDir: this.dataDir });
    this.tts = new TtsService();
    this.mcp = new McpClientService({ db: this.db });
    this.plugins = new PluginService({ db: this.db });
    this.tools = new ToolService({ db: this.db, mcp: this.mcp, plugins: this.plugins });
    this.lastRetrieval = null;
  }

  get db() {
    return this.library.store.db;
  }

  get settings() {
    return this._settings ?? loadSettings({ dataDir: this.dataDir, demo: this.demo });
  }

  providerFor(settings) {
    if (this._provider) return this._provider;
    return getProvider(settings?.provider || runtimeSettings(this.settings).provider);
  }

  get provider() {
    if (this._provider) return this._provider;
    // provider 名字也要过 runtimeSettings（环境变量只填空缺，文件里的值优先）
    return getProvider(runtimeSettings(this.settings).provider);
  }

  /** 全局设置 + 会话覆盖项 + 环境变量。 */
  runtime(chat) {
    // chat 是 getChat/listChats 的 hydrate 结果：覆盖项在 chat.settings（对象），
    // 不是 chat.settings_json（那是原始字符串，spread 出来会变成一堆字符下标）。
    const overrides = chat?.settings
      ?? (typeof chat?.settings_json === 'string' ? JSON.parse(chat.settings_json || '{}') : {});
    // 必须用 mergeSettings：直接用展开会丢掉「哪些键是用户显式写过的」，
    // 环境变量就会把等于默认值的配置（provider=openai 之类）顶掉。
    return runtimeSettings(mergeSettings(this.settings, overrides ?? {}));
  }

  // -------------------------------------------------------------------------
  // 会话 CRUD（含单聊 + 群聊）
  // -------------------------------------------------------------------------
  createChat({
    characterId, characterIds = null, isGroup = false, groupMode = 'natural', members = null,
    personalId = null, title = '', settings = {}, greetingIndex = null,
  } = {}) {
    const idList = Array.isArray(characterIds) && characterIds.length
      ? [...new Set(characterIds.filter(Boolean))]
      : (Array.isArray(members) && members.length
        ? [...new Set(members.map((m) => (typeof m === 'string' ? m : m?.characterId)).filter(Boolean))]
        : (characterId ? [characterId] : []));
    const primaryId = characterId || idList[0];
    if (!primaryId) throw Object.assign(new Error('请至少选择一个角色'), { status: 400 });
    const character = chars.getCharacter(this.db, primaryId);
    if (!character) throw Object.assign(new Error('角色不存在'), { status: 404 });
    for (const mid of idList) {
      if (!chars.getCharacter(this.db, mid)) throw Object.assign(new Error(`群成员角色不存在：${mid}`), { status: 404 });
    }
    const resolvedPersonal = personalId || chars.getDefaultPersonal(this.db)?.id || null;
    const coercedSettings = Object.keys(settings ?? {}).length ? normalizeSettingsPatch(settings) : {};
    const groupTitle = title || ((isGroup || idList.length > 1)
      ? `${idList.map((id) => chars.getCharacter(this.db, id)?.name).filter(Boolean).slice(0, 3).join('、')} 群聊`
      : '');
    const chat = chats.createChat(this.db, {
      characterId: primaryId,
      characterIds: idList,
      members,
      isGroup: isGroup || idList.length > 1,
      groupMode,
      personalId: resolvedPersonal,
      title: groupTitle || title,
      settings: coercedSettings,
    });
    if (greetingIndex !== null && greetingIndex !== undefined && greetingIndex !== '') {
      const idx = Math.max(0, Number(greetingIndex) || 0);
      const groupOnly = Array.isArray(character.card?.data?.group_only_greetings) ? character.card.data.group_only_greetings : [];
      const alts = Array.isArray(character.card?.data?.alternate_greetings) ? character.card.data.alternate_greetings : [];
      const body = chat.is_group && groupOnly.length && idx === 0
        ? String(groupOnly[0] ?? character.card?.data?.first_mes ?? '').trim()
        : (idx === 0 ? String(character.card?.data?.first_mes ?? '').trim() : String(alts[idx - 1] ?? '').trim());
      if (body) {
        messages.appendMessage(this.db, {
          chatId: chat.id,
          role: 'assistant',
          characterId: character.id,
          speakerName: character.name,
          body,
          meta: { greetingIndex: idx },
        });
      }
    }
    return this.detail(chat.id);
  }

  listChats({ characterId, q, pinned, isGroup } = {}) {
    return chats.listChats(this.db, { characterId, q, pinned, isGroup }).map((c) => ({
      id: c.id,
      characterId: c.character_id,
      characterName: c.character_name ?? '',
      avatarUrl: c.character_avatar_path ? `/assets/${c.character_avatar_path.split('/').pop()}` : null,
      title: c.title,
      pinned: c.pinned,
      isGroup: !!c.is_group,
      groupMode: c.group_mode ?? 'natural',
      memberCount: Number(c.member_count ?? (c.is_group ? 1 : 1)),
      summary: c.summary,
      messageCount: c.message_count ?? 0,
      lastMessageAt: c.last_message_at ?? null,
      lastMessageBody: String(c.last_message_body ?? '').replace(/\s+/g, ' ').slice(0, 80),
      updatedAt: c.updated_at,
    }));
  }

  addMember(chatId, opts = {}) {
    const ch = chars.getCharacter(this.db, opts.characterId);
    if (!ch) throw Object.assign(new Error('角色不存在'), { status: 404 });
    const res = chats.addChatMember(this.db, chatId, opts);
    if (!res) throw Object.assign(new Error('会话不存在'), { status: 404 });
    return this.detail(chatId);
  }

  updateMember(chatId, characterId, patch = {}) {
    const res = chats.updateChatMember(this.db, chatId, characterId, patch);
    if (!res) throw Object.assign(new Error('群成员不存在'), { status: 404 });
    return this.detail(chatId);
  }

  removeMember(chatId, characterId) {
    const res = chats.removeChatMember(this.db, chatId, characterId);
    if (!res) throw Object.assign(new Error('群成员或会话不存在'), { status: 404 });
    return this.detail(chatId);
  }

  setGroupMode(chatId, groupMode) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) return null;
    chats.updateChat(this.db, chatId, { groupMode });
    return this.detail(chatId);
  }

  detail(id, { limit = 200 } = {}) {
    const chat = chats.getChat(this.db, id);
    if (!chat) return null;
    const character = chars.getCharacter(this.db, chat.character_id);
    const rawMembers = chat.is_group ? chats.listChatMembers(this.db, id) : [];
    const memberAvatars = new Map();
    if (character) memberAvatars.set(character.id, character.avatar_path);
    const members = rawMembers.map((m) => {
      if (m.avatarPath) memberAvatars.set(m.characterId, m.avatarPath);
      const mc = chars.getCharacter(this.db, m.characterId);
      return {
        ...m,
        avatarUrl: m.avatarPath ? `/assets/${m.avatarPath.split('/').pop()}` : null,
        expressions: mc ? extractExpressionMap(mc.card) : {},
        voice: mc?.card?.data?.extensions?.caveduck?.voice ?? null,
      };
    });
    const msgs = messages.recentMessages(this.db, id, limit);
    const totalMessages = messages.countMessages(this.db, id);
    const spec = widgetSpec(character?.card);
    const world = character?.world_id ? chars.getWorld(this.db, character.world_id) : null;
    const personal = chat.personal_id ? chars.getPersonal(this.db, chat.personal_id) : chars.getDefaultPersonal(this.db);
    const personals = chars.listPersonals(this.db);
    const rt = this.runtime(chat);
    const cardRules = character?.card?.data?.extensions?.regex_scripts
      ?? character?.card?.extensions?.regex_scripts ?? [];
    const displayRegexRules = dedupeRegexRules([
      ...(Array.isArray(cardRules) ? cardRules : []),
      ...(Array.isArray(rt.regexRules) ? rt.regexRules : []),
    ]).filter((r) => r.enabled && (r.applyTo === 'display' || r.applyTo === 'both'));
    return {
      id: chat.id,
      characterId: chat.character_id,
      characterName: character?.name ?? '',
      avatarUrl: character?.avatar_path ? `/assets/${character.avatar_path.split('/').pop()}` : null,
      expressions: character ? extractExpressionMap(character.card) : {},
      sceneMedia: character ? extractSceneMediaList(character.card) : [],
      voice: character?.card?.data?.extensions?.caveduck?.voice ?? null,
      isGroup: !!chat.is_group,
      groupMode: chat.group_mode ?? 'natural',
      members,
      title: chat.title,
      pinned: chat.pinned,
      summary: chat.summary,
      personalId: personal?.id ?? null,
      personal: personal ? { id: personal.id, name: personal.name, persona: personal.persona, isDefault: personal.is_default } : null,
      personals: personals.map((p) => ({ id: p.id, name: p.name, persona: p.persona, isDefault: p.is_default })),
      state: chat.state ?? {},
      stateSummary: stateSummary(spec, chat.state ?? {}),
      widget: spec ? {
        template: spec.template,
        labels: spec.labels,
        textVars: spec.textVars,
        stateVars: spec.stateVars,
        entryLabels: spec.entryLabels,
      } : null,
      world: world ? {
        id: world.id,
        name: world.name,
        description: world.description,
        loreCount: world.lorebook?.entries?.length ?? 0,
      } : null,
      greetings: {
        first_mes: character?.card?.data?.first_mes ?? '',
        alternate_greetings: Array.isArray(character?.card?.data?.alternate_greetings)
          ? character.card.data.alternate_greetings : [],
        group_only_greetings: Array.isArray(character?.card?.data?.group_only_greetings)
          ? character.card.data.group_only_greetings : [],
      },
      knobs: normalizeKnobs(rt),
      lorebookPosition: rt.lorebookPosition ?? 'before_char',
      promptCacheMode: rt.promptCacheMode ?? 'off',
      promptPresetId: rt.promptPresetId ?? '',
      director: {
        enabled: !!rt.directorEnabled,
        pacing: rt.directorPacing ?? 'balanced',
        model: rt.directorModel ?? '',
      },
      toolsEnabled: !!rt.toolsEnabled,
      tts: {
        provider: rt.ttsProvider ?? 'browser',
        autoPlay: !!rt.ttsAutoPlay,
        readMode: rt.ttsReadMode ?? 'all',
      },
      knobCatalog: KNOB_CATALOG,
      settings: chat.settings ?? {},
      updatedAt: chat.updated_at,
      messages: msgs.map((m) => publicMessage(m, memberAvatars)),
      totalMessages,
      hasMoreMessages: totalMessages > msgs.length,
      displayRegexRules,
      counts: memories.memoryCounts(this.db, id),
      memory: this.memory.status(id),
      vector: this.vectors.status({ chatId: id, settings: rt }),
      decision: {
        enabled: !!rt.decision,
        mode: rt.decisionMode ?? 'systemone',
        model: rt.decisionModel ?? '',
      },
    };
  }

  /** 向上翻页拉取更早的历史消息（配合 detail 的最新窗口使用）。 */
  listOlderMessages(chatId, { beforeId, limit = 100 } = {}) {
    if (!chats.getChat(this.db, chatId)) return null;
    const capped = Math.max(1, Math.min(500, Number(limit) || 100));
    const hasBefore = beforeId != null && beforeId !== '';
    const rows = messages.listMessages(this.db, chatId, {
      beforeId: hasBefore ? Number(beforeId) : undefined,
      limit: capped + 1,
    });
    const hasMore = rows.length > capped;
    const slice = hasMore
      ? (hasBefore ? rows.slice(rows.length - capped) : rows.slice(0, capped))
      : rows;
    const items = slice.map(publicMessage);
    return { items, hasMore };
  }

  /** 更新会话级覆盖项（含三旋钮、世界书位置、历史/预算、单会话 model/maxTokens 覆写等），只落显式传入且校验通过的键。 */
  updateSettings(id, patch = {}) {
    const chat = chats.getChat(this.db, id);
    if (!chat) return null;
    const clearModel = 'model' in patch && (patch.model === null || String(patch.model).trim() === '');
    const clearMaxTokens = 'maxTokens' in patch && (patch.maxTokens === null || String(patch.maxTokens).trim() === '');
    const cleanPatch = { ...patch };
    if (clearModel) delete cleanPatch.model;
    if (clearMaxTokens) delete cleanPatch.maxTokens;
    const coerced = normalizeSettingsPatch(cleanPatch);
    const next = { ...(chat.settings ?? {}), ...coerced };
    if (clearModel) delete next.model;
    if (clearMaxTokens) delete next.maxTokens;
    chats.updateChat(this.db, id, { settings: next });
    return this.detail(id);
  }

  setPersonal(id, personalId = null) {
    if (!chats.getChat(this.db, id)) return null;
    if (personalId && !chars.getPersonal(this.db, personalId)) {
      throw Object.assign(new Error('玩家人设不存在'), { status: 404 });
    }
    return chats.updateChat(this.db, id, { personalId: personalId || null });
  }

  rename(id, title) {
    if (!chats.getChat(this.db, id)) return null;
    return chats.renameChat(this.db, id, title);
  }

  pin(id, pinned = true) {
    if (!chats.getChat(this.db, id)) return null;
    return chats.pinChat(this.db, id, pinned);
  }

  remove(id) {
    return chats.deleteChat(this.db, id);
  }

  /** 会话统计（陪伴天数 / 双方消息数 / 总字数 / 记忆条数）。 */
  stats(id) {
    const chat = chats.getChat(this.db, id);
    if (!chat) return null;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS messages,
             SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS userMessages,
             SUM(CASE WHEN role = 'assistant' THEN 1 ELSE 0 END) AS assistantMessages,
             COALESCE(SUM(LENGTH(body)), 0) AS totalChars,
             COALESCE(SUM(CASE WHEN role = 'user' THEN LENGTH(body) ELSE 0 END), 0) AS userChars,
             COALESCE(SUM(CASE WHEN role = 'assistant' THEN LENGTH(body) ELSE 0 END), 0) AS assistantChars,
             MIN(created_at) AS firstAt,
             MAX(created_at) AS lastAt
        FROM message WHERE chat_id = ?
    `).get(id);
    const memCount = this.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE chat_id = ?').get(id)?.n ?? 0;
    const firstAt = row?.firstAt ?? chat.created_at;
    const lastAt = row?.lastAt ?? chat.updated_at;
    const activeDays = row?.messages > 0
      ? Math.max(1, Math.ceil((lastAt - firstAt) / 86_400_000) || 1)
      : 0;
    return {
      chatId: id,
      messages: Number(row?.messages ?? 0),
      userMessages: Number(row?.userMessages ?? 0),
      assistantMessages: Number(row?.assistantMessages ?? 0),
      totalChars: Number(row?.totalChars ?? 0),
      userChars: Number(row?.userChars ?? 0),
      assistantChars: Number(row?.assistantChars ?? 0),
      memories: Number(memCount),
      activeDays,
      firstAt: row?.firstAt ?? null,
      lastAt: row?.lastAt ?? null,
    };
  }

  /** 克隆一个会话（可选截断到指定 messageId 为止，从半路分叉另一条时间线）。 */
  cloneChat(chatId, { upToMessageId = null, title = '' } = {}) {
    const src = chats.getChat(this.db, chatId);
    if (!src) return null;
    const cutoff = upToMessageId != null ? Number(upToMessageId) : null;
    const rows = messages.listMessages(this.db, chatId, { limit: 100_000 })
      .filter((m) => cutoff == null || m.id <= cutoff);
    const memRows = this.db.prepare('SELECT * FROM memory WHERE chat_id = ? ORDER BY id').all(chatId);
    const memberRows = src.is_group ? chats.listChatMembers(this.db, chatId) : [];

    const clonedState = cutoff != null
      ? this._replayState(chatId, { beforeId: cutoff + 1 }).state
      : (src.state ?? {});
    const cloneTitle = String(title || '').trim() || `${src.title || '会话'}（克隆）`;

    const created = withTx(this.db, () => {
      const next = chats.createChat(this.db, {
        characterId: src.character_id,
        members: memberRows,
        isGroup: !!src.is_group,
        groupMode: src.group_mode ?? 'natural',
        personalId: src.personal_id,
        title: cloneTitle,
        state: clonedState,
        summary: cutoff != null && (src.compacted_through_id ?? 0) > cutoff ? '' : (src.summary ?? ''),
        settings: src.settings ?? {},
        pinned: false,
      });
      let maxNewMsgId = 0;
      let maxMatchedOldId = 0;
      const oldToNewId = new Map();
      for (const m of rows) {
        const inserted = messages.appendMessage(this.db, {
          chatId: next.id,
          role: m.role,
          characterId: m.character_id ?? null,
          speakerName: m.speaker_name ?? '',
          body: m.body,
          raw: m.raw,
          statePatch: m.state_patch,
          meta: m.meta ?? {},
          createdAt: m.created_at,
        });
        oldToNewId.set(m.id, inserted.id);
        if (m.id <= (src.compacted_through_id ?? 0)) maxMatchedOldId = inserted.id;
        maxNewMsgId = inserted.id;
      }
      if (maxMatchedOldId > 0 && !(cutoff != null && (src.compacted_through_id ?? 0) > cutoff)) {
        this.db.prepare('UPDATE chat SET compacted_through_id = ?, compacted_at = ? WHERE id = ?')
          .run(Math.min(maxMatchedOldId, maxNewMsgId), src.compacted_at ?? null, next.id);
      }
      for (const mem of memRows) {
        let metaJson = mem.meta_json ?? '{}';
        if (mem.kind === 'summary') {
          let metaObj = {};
          try { metaObj = JSON.parse(metaJson); } catch { metaObj = {}; }
          if (metaObj.compactedThroughId != null) {
            if (cutoff != null && Number(metaObj.compactedThroughId) > cutoff) continue;
            const mappedCut = oldToNewId.get(Number(metaObj.compactedThroughId));
            metaObj.compactedThroughId = mappedCut ?? null;
            metaJson = JSON.stringify(metaObj);
          }
        }
        this.db.prepare(`
          INSERT INTO memory (chat_id, kind, content, pinned, meta_json, created_at)
          VALUES (?,?,?,?,?,?)
        `).run(next.id, mem.kind, mem.content, mem.pinned, metaJson, mem.created_at);
      }
      return next;
    });
    return this.detail(created.id);
  }

  // -------------------------------------------------------------------------
  // 组装
  // -------------------------------------------------------------------------
  /** 组装而不发送（提示词检查器 / 测试用）。
   *  options:
   *    settingsOverride 覆盖设置
   *    historyBefore    只取 id 小于它的历史（重生成时把「这一轮的用户话」排除掉）
   *    allowEmptyInput  续写模式：输入为空，最后一条历史就是模型自己的半截回复
   *    skipStateProtocol 续写时不注入状态协议（插在末尾会破坏 prefill）
   */
  _resolvePreset(settings = {}) {
    const pid = String(settings.promptPresetId ?? '').trim();
    if (pid) {
      const builtin = resolveBuiltinPreset(pid);
      if (builtin) return builtin;
      const row = extras.getPromptPreset(this.db, pid);
      if (row) return { id: row.id, name: row.name, ...(row.preset ?? {}) };
    }
    const def = extras.getDefaultPromptPreset(this.db);
    return def ? { id: def.id, name: def.name, ...(def.preset ?? {}) } : null;
  }

  _resolveAttachments(rawList = []) {
    if (!Array.isArray(rawList) || !rawList.length) return [];
    const out = [];
    for (const a of rawList) {
      if (!a || typeof a !== 'object') continue;
      let base64 = a.base64 ? String(a.base64) : '';
      let dataUrl = a.dataUrl ? String(a.dataUrl) : '';
      let mime = String(a.mime || 'image/png');
      if (!base64 && !dataUrl && a.path) {
        const buf = this.library.readAvatar(a.path);
        if (buf) {
          base64 = buf.toString('base64');
          dataUrl = `data:${mime};base64,${base64}`;
        }
      }
      if (dataUrl && !base64) {
        const hit = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
        if (hit) { mime = hit[1]; base64 = hit[2]; }
      }
      if (base64 || a.textContent) {
        out.push({
          id: a.id || '',
          name: a.name || '',
          mime,
          url: a.url || '',
          path: a.path || '',
          ...(base64 ? { base64, dataUrl: dataUrl || `data:${mime};base64,${base64}` } : {}),
          ...(a.caption ? { caption: String(a.caption) } : {}),
          ...(a.textContent ? { textContent: String(a.textContent) } : {}),
        });
      }
    }
    return out;
  }

  prepare(chatId, input, {
    settingsOverride = {}, historyBefore = null, allowEmptyInput = false, skipStateProtocol = false,
    withText = false, stateOverride = null, retrievalHits = null, retrievalNote = '', semanticLoreHits = [],
    speakerId = null, directorPlan = null, inputAttachments = null, isPrefill = undefined,
  } = {}) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const members = chat.is_group ? chats.listChatMembers(this.db, chatId) : [];
    const targetCharId = speakerId || chat.character_id;
    const character = chars.getCharacter(this.db, targetCharId) ?? chars.getCharacter(this.db, chat.character_id);
    if (!character) throw Object.assign(new Error('角色不存在'), { status: 404 });

    let settings = { ...this.runtime(chat), ...settingsOverride };
    const preset = this._resolvePreset(settings);
    if (preset && !chat.settings?.model) {
      if (preset.temperature !== undefined && chat.settings?.temperature === undefined) settings.temperature = preset.temperature;
      if (preset.maxTokens !== undefined && chat.settings?.maxTokens === undefined) settings.maxTokens = preset.maxTokens;
      if (preset.budget !== undefined && chat.settings?.budget === undefined) settings.budget = preset.budget;
    }

    const personal = chat.personal_id
      ? chars.getPersonal(this.db, chat.personal_id)
      : chars.getDefaultPersonal(this.db);
    const world = character.world_id ? chars.getWorld(this.db, character.world_id) : null;

    const throughId = Number(chat.compacted_through_id ?? 0);
    const hasSummary = Boolean(String(chat.summary ?? '').trim()) && throughId > 0;
    const allRecent = historyBefore == null
      ? messages.recentMessages(this.db, chatId, settings.historyLimit)
      : messages.listMessages(this.db, chatId, { beforeId: historyBefore, limit: settings.historyLimit });
    const uncompactedRecent = hasSummary ? allRecent.filter((m) => m.id > throughId) : allRecent;
    const historyRows = (hasSummary && uncompactedRecent.length) ? uncompactedRecent : allRecent;
    const historyIds = new Set(historyRows.map((m) => m.id));
    const history = historyRows.map((m) => ({
      role: m.role,
      speakerName: m.speaker_name || (m.role === 'user' ? (personal?.name ?? '你') : character.name),
      content: m.body || m.raw || '',
      attachments: this._resolveAttachments(m.meta?.attachments),
    }));

    const hits = Array.isArray(retrievalHits)
      ? retrievalHits.filter((r) => !historyIds.has(r.id)).slice(0, settings.retrievalLimit)
      : (settings.retrieval
        ? search.searchMessages(this.db, input, {
          chatId,
          limit: Math.max(settings.retrievalLimit * 3, settings.retrievalLimit + historyIds.size),
        }).filter((r) => !historyIds.has(r.id)).slice(0, settings.retrievalLimit)
        : []);

    const chatVars = extras.listVariables(this.db, { scope: `chat:${chatId}` });
    const globalVars = extras.listVariables(this.db, { scope: 'global' });
    const state = stateOverride ?? chat.state ?? {};

    const lore = matchLorebook({ card: character.card, world, input, history: historyRows, state, vars: chatVars });
    if (Array.isArray(semanticLoreHits) && semanticLoreHits.length) {
      lore.hits = mergeLoreHits({
        keywordHits: lore.hits,
        semanticHits: semanticLoreHits,
        state,
        vars: chatVars,
      });
    }
    const spec = widgetSpec(character.card);
    const knobDir = buildKnobDirectives(settings, { history: historyRows, state });
    const macroCtx = {
      char: {
        name: character.name,
        description: character.card?.data?.description ?? '',
        personality: character.card?.data?.personality ?? '',
        scenario: character.card?.data?.scenario ?? '',
      },
      user: { name: personal?.name ?? '你', persona: personal?.persona ?? {} },
      group: members.length > 1 ? members.map((m) => m.name) : '',
      vars: chatVars,
      globalVars,
      state,
      input,
      lastMessage: historyRows.length ? (historyRows[historyRows.length - 1].body ?? '') : '',
    };
    const cardRules = character.card?.data?.extensions?.regex_scripts
      ?? character.card?.extensions?.regex_scripts ?? [];
    const regexRules = dedupeRegexRules([
      ...(Array.isArray(cardRules) ? cardRules : []),
      ...(Array.isArray(settings.regexRules) ? settings.regexRules : []),
    ]);

    const exprMap = extractExpressionMap(character.card);
    const exprDirective = skipStateProtocol ? '' : buildExpressionDirective(exprMap);
    const sceneMedia = extractSceneMediaList(character.card, { includeExpressionsFallback: true });
    const sceneDirective = skipStateProtocol ? '' : buildSceneImagesDirective(sceneMedia, { enabled: !!knobDir.knobs.multiImageReply });
    const stateProtocolBase = skipStateProtocol
      ? ''
      : (String(settings.stateProtocol ?? '').trim()
        ? settings.stateProtocol
        : buildStateProtocol(spec, state));
    const stateProtocol = [stateProtocolBase, knobDir.postHistoryAppend, exprDirective, sceneDirective].filter(Boolean).join('\n\n');

    const presetRules = preset?.writingRules !== undefined && preset.writingRules !== ''
      ? preset.writingRules
      : DEFAULT_RULES;
    const writingRules = knobDir.rulesAppend ? `${presetRules}\n\n${knobDir.rulesAppend}` : (preset?.writingRules || undefined);

    const resolvedInputAtts = this._resolveAttachments(inputAttachments);
    const memberCards = new Map();
    if (members.length > 1) {
      for (const m of members) {
        const mc = chars.getCharacter(this.db, m.characterId);
        if (mc) memberCards.set(m.characterId, mc);
      }
    }
    const groupCtx = members.length > 1
      ? { speaker: members.find((m) => m.characterId === character.id) ?? { characterId: character.id, name: character.name }, members, memberCards }
      : null;

    const prompt = buildPrompt({
      card: character.card,
      world,
      lorebookHits: lore.hits,
      persona: personal ? { name: personal.name, persona: personal.persona } : null,
      memory: memoryForPrompt(this.db, chat, chatId),
      retrieval: hits,
      history,
      group: groupCtx,
      directorPlan,
      writingRules,
      stateProtocol,
      input,
      inputAttachments: resolvedInputAtts.filter((a) => !a.textContent && (a.base64 || a.dataUrl)),
      allowEmptyInput: allowEmptyInput || resolvedInputAtts.length > 0,
      ...(isPrefill !== undefined ? { isPrefill } : {}),
    }, {
      budget: settings.budget,
      systemBase: preset?.systemBase || undefined,
      writingRules,
      postHistoryAppend: preset?.postHistory || '',
      lorebookPosition: settings.lorebookPosition,
      promptCacheMode: settings.promptCacheMode,
      withText,
      macros: macroCtx,
      regexRules,
    });

    return {
      chat, character, personal, world, settings, prompt, retrieval: hits,
      lorebookHits: lore.hits, knobs: knobDir.knobs, spec, state,
      expressions: exprMap,
      sceneMedia,
      multiImageReply: !!knobDir.knobs.multiImageReply,
      preset: preset ? { id: preset.id, name: preset.name } : null,
      retrievalNote: retrievalNote || (settings.retrieval ? 'fts' : 'off'),
      regexRules,
    };
  }

  /**
   * 规划本轮的召回：决策模型判「要不要回忆 / 是不是场外」，再跑 FTS + 向量两路，
   * 用 RRF 融合。全程不抛错 —— 任何一步失败都退回「只用 FTS」。
   */
  async planRetrieval(chatId, input, settingsOverride = {}, { historyBefore = null } = {}) {
    const chat = chats.getChat(this.db, chatId);
    const settings = { ...this.runtime(chat), ...settingsOverride };
    const text = String(input ?? '').trim();
    if (!settings.retrieval || !text) {
      const out = { hits: [], note: settings.retrieval ? 'empty-input' : 'off', plan: null, queries: [] };
      this.lastRetrieval = out;
      return out;
    }

    const plan = await this.decisions.plan({ text, state: chat?.state ?? {}, settings });
    if (plan.needMemory === false) {
      const out = { hits: [], note: `decision:skip(${plan.mode})`, plan, queries: [] };
      this.lastRetrieval = out;
      return out;
    }

    const queries = (plan.queries?.length ? plan.queries : [text]).slice(0, 3);
    const ftsLists = [];
    for (const q of queries) {
      try {
        ftsLists.push(search.searchMessages(this.db, q, { chatId, limit: Math.max(4, settings.retrievalLimit * 3) }));
      } catch { /* FTS 语法炸了就当这一路没结果 */ }
    }

    let vectorRows = [];
    let memoryRows = [];
    let loreHits = [];
    let vectorNote = '';
    if (settings.embedding) {
      try {
        vectorRows = await this.vectors.searchMessages(chatId, [text, ...queries], {
          limit: Math.max(4, settings.retrievalLimit * 3), settings,
        });
      } catch (err) {
        vectorNote = `vector-error:${err?.message ?? err}`;
      }
      try {
        memoryRows = await this.vectors.searchMemories(chatId, [text, ...queries], { limit: 2, settings });
      } catch { /* 记忆召回失败不影响消息召回 */ }
      try {
        const character = chat ? chars.getCharacter(this.db, chat.character_id) : null;
        const world = character?.world_id ? chars.getWorld(this.db, character.world_id) : null;
        if (character) {
          const loreVars = extras.listVariables(this.db, { scope: `chat:${chatId}` });
          loreHits = await this.vectors.searchLore({
            card: character.card,
            cardId: character.id,
            world,
            texts: [text, ...queries],
            limit: 3,
            settings,
            state: chat?.state ?? {},
            vars: loreVars,
          });
        }
      } catch { /* 世界书语义召回失败不影响主流程 */ }
    }

    const fused = rrfFuse([
      ftsLists.flat().map((r) => r.id),
      vectorRows.map((r) => r.id),
    ], { k: 60, weights: [1, vectorRows.length ? 1.2 : 0] });

    const recentWindow = historyBefore == null
      ? messages.recentMessages(this.db, chatId, settings.historyLimit)
      : messages.listMessages(this.db, chatId, { beforeId: historyBefore, limit: settings.historyLimit });
    const historyIds = new Set(recentWindow.map((m) => m.id));

    const byId = new Map();
    for (const row of [...ftsLists.flat(), ...vectorRows]) byId.set(row.id, row);
    const hits = fused
      .map((f) => byId.get(f.id))
      .filter((r) => r && !historyIds.has(r.id))
      .slice(0, settings.retrievalLimit)
      // 截断：召回块要小才不会被预算整段丢掉（旧剧情不需要整段 800 字）
      .map((h) => (String(h.body ?? '').length > 300
        ? { ...h, body: `${String(h.body).slice(0, 300)}…` }
        : h));
    // 旧记忆作为额外片段追加，不占消息名额的一半以上
    for (const mem of memoryRows.slice(0, 2)) {
      const body = String(mem.body ?? '');
      hits.push({
        id: `mem-${mem.id}`,
        role: 'memory',
        body: `（旧记忆）${body.length > 220 ? `${body.slice(0, 220)}…` : body}`,
        score: mem.score,
        source: 'vector-memory',
      });
    }

    const out = {
      hits,
      loreHits,
      note: [
        `decision:${plan.mode}`,
        `queries:${queries.length}`,
        `fts:${ftsLists.reduce((n, l) => n + l.length, 0)}`,
        `vec:${vectorRows.length}`,
        memoryRows.length ? `mem:${memoryRows.length}` : '',
        loreHits.length ? `lore:${loreHits.length}` : '',
        vectorNote,
      ].filter(Boolean).join(' '),
      plan,
      queries,
    };
    this.lastRetrieval = out;
    return out;
  }

  /** 生成结束后补索引：不阻塞 SSE，失败只记在 vector.lastError。 */
  scheduleVectorIndex(chatId, { limit = 96 } = {}) {
    try {
      const chat = chats.getChat(this.db, chatId);
      const rt = this.runtime(chat);
      if (!rt.embedding) return;
      this.vectors.indexChat(chatId, { limit, settings: rt }).catch(() => {});
      const character = chat ? chars.getCharacter(this.db, chat.character_id) : null;
      const world = character?.world_id ? chars.getWorld(this.db, character.world_id) : null;
      if (character) {
        this.vectors.indexLore({ card: character.card, cardId: character.id, world, limit: 64, settings: rt }).catch(() => {});
      }
    } catch { /* 索引不是主流程 */ }
  }

  // -------------------------------------------------------------------------
  // 发送 / 重生成 / 续写 / 编辑
  // -------------------------------------------------------------------------
  async _pickSmartGroupIds({ chat, members, history, input, settings }) {
    try {
      const aux = resolveAuxSettings(settings);
      const res = await this.providerFor(aux).complete({
        baseUrl: aux.baseUrl,
        apiKey: aux.apiKey,
        model: aux.model,
        headers: aux.headers,
        messages: buildGroupSelectMessages({
          members, history, input, customPrompt: settings.groupSelectPrompt || '',
        }),
        temperature: 0.2,
        maxTokens: 160,
      });
      return parseGroupSelection(res?.text, members).speakerIds;
    } catch {
      return [];
    }
  }

  async _captionImageAttachments(attachments = [], settings = {}) {
    const out = [];
    for (const a of attachments) {
      if (!a || !a.base64 || a.caption || a.textContent) { out.push(a); continue; }
      try {
        const res = await this.providerFor(settings).complete({
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model,
          headers: settings.headers,
          messages: [{
            role: 'user',
            content: '【任务：图片描述】请客观、简明描述图片里的主要画面、人物神态与场景细节（≤120字）。',
            attachments: [a],
          }],
          maxTokens: 200,
        });
        out.push({ ...a, caption: String(res?.text ?? '').trim() });
      } catch {
        out.push(a);
      }
    }
    return out;
  }

  async *send({
    chatId, input = '', attachments = [], speakerId = null, groupMode = null, manualDirectorNote = '', signal, settingsOverride = {},
  }) {
    const rawInput = String(input ?? '').trim();
    const resolvedAtts = this._resolveAttachments(attachments);
    if (!rawInput && !resolvedAtts.length) throw Object.assign(new Error('消息不能为空'), { status: 400 });

    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const baseRuntime = { ...this.runtime(chat), ...settingsOverride };

    // 文本附件直入当轮输入；图像附件如在 caption 模式下先做描述归纳
    const textAttNotes = resolvedAtts.filter((a) => a.textContent).map((a) => `\n\n[附件 ${a.name || 'file'}]\n${a.textContent.slice(0, 4000)}`);
    let combinedInput = rawInput + textAttNotes.join('');
    let finalAtts = resolvedAtts.filter((a) => !a.textContent);
    if (finalAtts.length && baseRuntime.visionMode === 'caption') {
      finalAtts = await this._captionImageAttachments(finalAtts, baseRuntime);
      const desc = finalAtts.map((a) => (a.caption ? `[附图说明：${a.caption}]` : '[用户发送了一张图片]')).join(' ');
      if (desc) combinedInput = [combinedInput, desc].filter(Boolean).join('\n');
    }

    const hookRes = await this.plugins.runHook('before:send', { content: combinedInput, chatId }, { chatId, characterId: chat.character_id });
    if (typeof hookRes.payload?.content === 'string' && hookRes.payload.content.trim()) {
      combinedInput = hookRes.payload.content.trim();
    }

    const userMeta = finalAtts.length ? { attachments: finalAtts.map(({ base64, dataUrl, ...rest }) => rest) } : {};
    const userMsg = messages.appendMessage(this.db, {
      chatId, role: 'user', body: combinedInput || '[图片]', meta: userMeta,
    });
    chats.maybeAutoTitle(this.db, chatId, combinedInput || '图片消息');
    yield { type: 'user', message: publicMessage(userMsg) };

    const members = chat.is_group ? chats.listChatMembers(this.db, chatId) : [];
    const activeMembers = members.filter((m) => !m.muted);
    let speakers = [{ characterId: chat.character_id, name: chars.getCharacter(this.db, chat.character_id)?.name ?? '角色' }];

    if (chat.is_group) {
      if (!activeMembers.length) throw Object.assign(new Error('群里所有角色都被静音了，请先取消至少一位成员的静音'), { status: 400 });
      const mode = groupMode || chat.group_mode || 'natural';
      const historyRows = messages.recentMessages(this.db, chatId, 16);
      const smartIds = mode === 'smart'
        ? await this._pickSmartGroupIds({ chat, members, history: historyRows, input: combinedInput, settings: baseRuntime })
        : null;
      speakers = selectGroupSpeakers({
        mode, members, input: combinedInput, history: historyRows, preferredSpeakerId: speakerId, smartPickedIds: smartIds,
      });
    }

    const retrieval = await this.planRetrieval(chatId, combinedInput, settingsOverride);

    for (let idx = 0; idx < speakers.length; idx++) {
      if (signal?.aborted) break;
      const sp = speakers[idx];
      const spChar = chars.getCharacter(this.db, sp.characterId);
      if (chat.is_group) {
        yield {
          type: 'turn_start',
          characterId: sp.characterId,
          speakerName: sp.name,
          avatarUrl: spChar?.avatar_path ? `/assets/${spChar.avatar_path.split('/').pop()}` : null,
        };
      }

      const historyRows = messages.recentMessages(this.db, chatId, 10);
      const dirPlan = (baseRuntime.directorEnabled || manualDirectorNote)
        ? await this.director.plan({
          characterName: sp.name,
          scenario: spChar?.card?.data?.scenario ?? '',
          summary: chat.summary ?? '',
          history: historyRows,
          input: combinedInput,
          settings: baseRuntime,
          manualNote: manualDirectorNote,
          groupMembers: members,
          signal,
        })
        : null;
      if (dirPlan) yield { type: 'director', plan: dirPlan, characterId: sp.characterId };

      // 群聊第二位起把前面的回复已经放进 history：注入明确的发言视角指令并禁用 assistant prefill，避免被当成续写上一人半截回复
      const isFollowTurn = idx > 0;
      const prepared = this.prepare(
        chatId,
        isFollowTurn ? `[请以「${sp.name}」的视角与口吻接续当前场景并作出回应]` : combinedInput,
        {
          settingsOverride,
          historyBefore: isFollowTurn ? null : userMsg.id,
          allowEmptyInput: false,
          isPrefill: false,
          retrievalHits: retrieval.hits,
          retrievalNote: retrieval.note,
          semanticLoreHits: retrieval.loreHits,
          speakerId: sp.characterId,
          directorPlan: dirPlan,
          inputAttachments: isFollowTurn ? [] : finalAtts,
        },
      );
      yield {
        type: 'prompt',
        report: prepared.prompt.report,
        retrieval: retrievalInfo(retrieval),
        characterId: sp.characterId,
        speakerName: sp.name,
      };
      yield* this._streamAssistant({
        chatId,
        characterId: sp.characterId,
        speakerName: chat.is_group ? sp.name : (spChar?.name ?? ''),
        expressions: prepared.expressions,
        sceneMedia: prepared.sceneMedia,
        multiImageReply: prepared.multiImageReply,
        directorPlan: dirPlan,
        prompt: prepared.prompt,
        settings: prepared.settings,
        spec: prepared.spec,
        prevState: prepared.state,
        signal,
      });
    }
  }

  /** 群聊点名 / 推进下一位发言（不需要用户输入新消息）。 */
  async *triggerGroupTurn({ chatId, speakerId = null, signal, settingsOverride = {} }) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const members = chat.is_group ? chats.listChatMembers(this.db, chatId) : [];
    const baseRuntime = { ...this.runtime(chat), ...settingsOverride };
    const historyRows = messages.recentMessages(this.db, chatId, 16);

    let chosen = { characterId: chat.character_id, name: chars.getCharacter(this.db, chat.character_id)?.name ?? '' };
    if (chat.is_group) {
      const picked = selectGroupSpeakers({
        mode: speakerId ? 'manual' : (chat.group_mode === 'all' ? 'natural' : chat.group_mode),
        members,
        history: historyRows,
        preferredSpeakerId: speakerId,
      });
      if (!picked.length) throw Object.assign(new Error('没有可发言的未静音群成员'), { status: 400 });
      chosen = picked[0];
    }
    const ch = chars.getCharacter(this.db, chosen.characterId);
    yield {
      type: 'turn_start',
      characterId: chosen.characterId,
      speakerName: chosen.name,
      avatarUrl: ch?.avatar_path ? `/assets/${ch.avatar_path.split('/').pop()}` : null,
    };
    const prepared = this.prepare(chatId, `[请以「${chosen.name || (ch?.name ?? '角色')}」的视角与口吻接续当前场景并作出回应]`, {
      settingsOverride,
      allowEmptyInput: false,
      isPrefill: false,
      skipStateProtocol: false,
      speakerId: chosen.characterId,
    });
    yield { type: 'prompt', report: prepared.prompt.report, characterId: chosen.characterId, speakerName: chosen.name };
    yield* this._streamAssistant({
      chatId,
      characterId: chosen.characterId,
      speakerName: chat.is_group ? chosen.name : (ch?.name ?? ''),
      expressions: prepared.expressions,
      sceneMedia: prepared.sceneMedia,
      multiImageReply: prepared.multiImageReply,
      prompt: prepared.prompt,
      settings: prepared.settings,
      spec: prepared.spec,
      prevState: prepared.state,
      signal,
    });
  }

  /**
   * 重生成：把目标助手消息（默认最后一条）连同其后的一切删掉，再用同一轮的用户输入写一遍。
   * 状态按剩余消息重放，压缩进度回退 —— 不能出现「状态里还留着已删那一轮的记忆」。
   */
  async *regenerate({ chatId, messageId = null, fromUser = false, signal }) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });

    const rows = messages.listMessages(this.db, chatId, { limit: 10_000 });
    if (!rows.length) throw Object.assign(new Error('还没有消息可以重生成'), { status: 400 });

    let target = null;
    let inputMsg = null;
    let keepId = null;
    let removedFrom = null;

    if (fromUser) {
      if (messageId != null) {
        target = rows.find((m) => m.id === Number(messageId));
        if (!target) throw Object.assign(new Error('消息不存在'), { status: 404 });
        if (target.role !== 'user') throw Object.assign(new Error('fromUser 模式只能指定用户消息'), { status: 400 });
      } else {
        target = [...rows].reverse().find((m) => m.role === 'user');
        if (!target) throw Object.assign(new Error('还没有用户消息可以重来'), { status: 400 });
      }
      inputMsg = target;
      keepId = target.id;
      const firstAfter = rows.find((m) => m.id > target.id);
      removedFrom = firstAfter ? firstAfter.id : target.id + 1;
    } else {
      if (messageId != null) {
        target = rows.find((m) => m.id === Number(messageId));
        if (!target) throw Object.assign(new Error('消息不存在'), { status: 404 });
        if (target.role !== 'assistant') throw Object.assign(new Error('只能对助手消息重生成'), { status: 400 });
      } else {
        target = [...rows].reverse().find((m) => m.role === 'assistant');
        if (!target) throw Object.assign(new Error('还没有回复可以重生成'), { status: 400 });
      }
      // 先确认前面确实有用户消息再删库，避免对开场白重生成把整场会话清空后报错
      inputMsg = [...rows].reverse().find((m) => m.id < target.id && m.role === 'user');
      if (!inputMsg) throw Object.assign(new Error('这之前没有用户消息'), { status: 400 });
      keepId = target.id - 1;
      removedFrom = target.id;
    }

    messages.deleteMessagesAfter(this.db, chatId, keepId);
    this._afterRollback(chatId);

    const retrieval = await this.planRetrieval(chatId, inputMsg.body, {}, { historyBefore: inputMsg.id });
    const prepared = this.prepare(chatId, inputMsg.body, {
      historyBefore: inputMsg.id,
      retrievalHits: retrieval.hits,
      retrievalNote: retrieval.note,
      semanticLoreHits: retrieval.loreHits,
    });

    yield { type: 'rolled-back', removedFrom };
    yield { type: 'prompt', report: prepared.prompt.report, retrieval: retrievalInfo(retrieval) };
    yield* this._streamAssistant({
      chatId,
      expressions: prepared.expressions,
      sceneMedia: prepared.sceneMedia,
      multiImageReply: prepared.multiImageReply,
      prompt: prepared.prompt,
      settings: prepared.settings,
      spec: prepared.spec,
      prevState: prepared.state,
      signal,
    });
  }

  /**
   * 续写：以最后一条助手消息当 prefill，让模型接着写，结果拼进同一条消息。
   * 不注入状态协议（它要排在末尾，会破坏 prefill）；模型若仍吐了状态块，照常解析。
   */
  async *continueReply({ chatId, signal }) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const last = messages.lastMessage(this.db, chatId);
    if (!last || last.role !== 'assistant') {
      throw Object.assign(new Error('最后一条不是助手回复，没法续写'), { status: 400 });
    }

    const prepared = this.prepare(chatId, '', {
      allowEmptyInput: true,
      isPrefill: true,
      skipStateProtocol: true,
    });

    yield { type: 'prompt', report: prepared.prompt.report };
    yield* this._streamAssistant({
      chatId,
      expressions: prepared.expressions,
      sceneMedia: prepared.sceneMedia,
      multiImageReply: false,
      prompt: prepared.prompt,
      settings: prepared.settings,
      spec: prepared.spec,
      prevState: prepared.state,
      signal,
      appendTo: last,
    });
  }

  /** 编辑消息正文。不自动重生成 —— 前端按需再调 regenerate。 */
  editMessage(chatId, messageId, body) {
    const msg = this.db.prepare('SELECT * FROM message WHERE id = ? AND chat_id = ?').get(messageId, chatId);
    if (!msg) throw Object.assign(new Error('消息不存在'), { status: 404 });
    const text = String(body ?? '').trim();
    if (!text) throw Object.assign(new Error('正文不能为空'), { status: 400 });

    const updated = messages.updateMessage(this.db, messageId, {
      role: msg.role,
      body: text,
      ...(msg.role === 'assistant' ? { raw: text } : {}),
    });
    if (msg.role === 'assistant') this._afterRollback(chatId, { stateOnly: true });
    return publicMessage(updated);
  }

  /** 删掉一条消息（后面的不动）。 */
  deleteMessage(chatId, messageId) {
    const msg = this.db.prepare('SELECT id, role FROM message WHERE id = ? AND chat_id = ?').get(messageId, chatId);
    if (!msg) return false;
    const ok = messages.deleteMessage(this.db, messageId);
    this._afterRollback(chatId, { maxCompactedValidId: Number(msg.id) - 1 });
    return ok;
  }

  /** 按剩余/指定范围内的消息重放 state_patch，算出一致累积状态。 */
  _replayState(chatId, { beforeId = null } = {}) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) return { chat: null, spec: null, state: {} };
    const character = chars.getCharacter(this.db, chat.character_id);
    const spec = widgetSpec(character?.card);
    const sql = beforeId == null
      ? 'SELECT state_patch_json FROM message WHERE chat_id = ? AND state_patch_json IS NOT NULL ORDER BY id'
      : 'SELECT state_patch_json FROM message WHERE chat_id = ? AND id < ? AND state_patch_json IS NOT NULL ORDER BY id';
    const rows = beforeId == null
      ? this.db.prepare(sql).all(chatId)
      : this.db.prepare(sql).all(chatId, beforeId);
    let state = {};
    for (const r of rows) {
      let patch = {};
      try { patch = JSON.parse(r.state_patch_json) ?? {}; } catch { patch = {}; }
      state = mergeState(state, patch, spec).state;
    }
    return { chat, spec, state };
  }

  /**
   * 为最后一条助手回复生成一个保留原稿的平行分支（swipe / variant）。
   */
  async *branchReply({ chatId, messageId = null, signal }) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const rows = messages.listMessages(this.db, chatId, { limit: 10_000 });
    if (!rows.length) throw Object.assign(new Error('还没有消息可以创建分支'), { status: 400 });

    const target = messageId != null
      ? rows.find((m) => m.id === Number(messageId))
      : [...rows].reverse().find((m) => m.role === 'assistant');
    if (!target) throw Object.assign(new Error('消息不存在'), { status: 404 });
    if (target.role !== 'assistant') throw Object.assign(new Error('只能为助手回复创建分支'), { status: 400 });
    if (target.id !== rows[rows.length - 1].id) {
      throw Object.assign(new Error('目前只支持为最后一条助手回复创建分支'), { status: 400 });
    }

    const inputMsg = rows.filter((m) => m.id < target.id && m.role === 'user').at(-1);
    if (!inputMsg) {
      throw Object.assign(new Error('开场白前面没有用户输入；可在角色详情页挑选不同开场白开聊'), { status: 400 });
    }

    const prevMeta = target.meta ?? {};
    const existingVariants = Array.isArray(prevMeta.variants) && prevMeta.variants.length
      ? structuredClone(prevMeta.variants)
      : [{
          body: target.body,
          raw: target.raw,
          statePatch: target.state_patch ?? null,
          model: prevMeta.model ?? null,
          ms: prevMeta.ms ?? null,
        }];

    const { state: baseState } = this._replayState(chatId, { beforeId: target.id });
    const prepared = this.prepare(chatId, inputMsg.body, {
      historyBefore: inputMsg.id,
      stateOverride: baseState,
    });

    yield { type: 'prompt', report: prepared.prompt.report };
    yield* this._streamAssistant({
      chatId,
      expressions: prepared.expressions,
      sceneMedia: prepared.sceneMedia,
      multiImageReply: prepared.multiImageReply,
      prompt: prepared.prompt,
      settings: prepared.settings,
      spec: prepared.spec,
      prevState: baseState,
      signal,
      replaceTarget: { target, existingVariants },
    });
  }

  /** 在一条助手消息的多个已生成分支间切换，同步重算会话状态。 */
  selectVariant(chatId, messageId, index) {
    const row = this.db.prepare('SELECT * FROM message WHERE id = ? AND chat_id = ?').get(Number(messageId), chatId);
    if (!row) throw Object.assign(new Error('消息不存在'), { status: 404 });
    const msg = messages.getMessage(this.db, Number(messageId));
    const variants = msg?.meta?.variants;
    if (!Array.isArray(variants) || !variants.length) {
      throw Object.assign(new Error('这条消息还没有其他分支'), { status: 400 });
    }
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= variants.length) {
      throw Object.assign(new Error(`分支序号超出范围：0–${variants.length - 1}`), { status: 400 });
    }
    const picked = variants[idx];
    const updated = messages.updateMessage(this.db, msg.id, {
      body: picked.body ?? msg.body,
      raw: picked.raw ?? picked.body ?? null,
      statePatch: picked.statePatch ?? null,
      meta: { ...(msg.meta ?? {}), variantIndex: idx, model: picked.model ?? msg.meta?.model },
    });
    this._afterRollback(chatId, { stateOnly: true });
    return {
      message: publicMessage(updated),
      state: chats.getChat(this.db, chatId)?.state ?? {},
    };
  }

  /**
   * 回滚之后收拾两件事：
   *   1. 状态按剩下消息里的 state_patch 重放（否则会留着已删那一轮的好感度/时间）；
   *   2. 压缩进度不能指到已删的消息上。
   */
  _afterRollback(chatId, { stateOnly = false, maxCompactedValidId = null } = {}) {
    const { chat, state } = this._replayState(chatId);
    if (!chat) return;
    chats.updateChat(this.db, chatId, { state });
    if (stateOnly) return;

    const maxRow = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS n, COALESCE(MAX(created_at), 0) AS ts FROM message WHERE chat_id = ?').get(chatId);
    const maxId = Number(maxRow?.n ?? 0);
    const ceiling = maxCompactedValidId == null ? maxId : Math.min(maxId, Number(maxCompactedValidId));
    if ((chat.compacted_through_id ?? 0) > ceiling) {
      const snaps = this.db.prepare("SELECT id, content, meta_json, created_at FROM memory WHERE chat_id = ? AND kind = 'summary' ORDER BY id DESC").all(chatId);
      const parseMeta = (raw) => { try { return JSON.parse(raw || '{}') || {}; } catch { return {}; } };
      let restored = null;
      const staleIds = [];
      for (const s of snaps) {
        const cut = Number(parseMeta(s.meta_json).compactedThroughId);
        const valid = ceiling > 0 && Number.isFinite(cut) && cut > 0 && cut <= ceiling;
        if (valid && !restored) {
          restored = { content: s.content, cutId: cut, createdAt: s.created_at };
        } else if (!valid || restored) {
          // 清除在回滚点之后的压缩快照；更早的有效快照保留作归档
          const isBeforeRestored = valid && restored;
          if (!isBeforeRestored) staleIds.push(s.id);
        }
      }
      if (staleIds.length) {
        const ph = staleIds.map(() => '?').join(',');
        this.db.prepare(`DELETE FROM embedding WHERE owner_kind = 'memory' AND owner_id IN (${staleIds.map(() => '?').join(',')})`)
          .run(...staleIds.map(String));
        this.db.prepare(`DELETE FROM memory WHERE id IN (${ph})`).run(...staleIds);
      }
      if (restored) {
        this.db.prepare('UPDATE chat SET summary = ?, compacted_through_id = ?, compacted_at = ? WHERE id = ?')
          .run(restored.content, restored.cutId, restored.createdAt, chatId);
      } else {
        this.db.prepare("UPDATE chat SET summary = '', compacted_through_id = 0, compacted_at = NULL WHERE id = ?")
          .run(chatId);
      }
    }
  }

  /** 一轮生成的公共后半段：瞬时重试 + 工具调用循环 + 流式输出 + 表情/状态提取 + 落库。 */
  async *_streamAssistant({
    chatId, characterId = null, speakerName = '', expressions = null, sceneMedia = null,
    multiImageReply = false, directorPlan = null,
    prompt, settings, spec, prevState, signal, appendTo = null, replaceTarget = null,
  }) {
    const startedAt = Date.now();
    let raw = '';
    let reasoning = '';
    let usage = null;
    let aborted = false;
    let truncated = false;
    let failure = null;
    const toolTrace = [];
    const activeProvider = this.providerFor(settings);
    const availableTools = settings.toolsEnabled
      ? this.tools.listTools({ chatId, characterId, settings, chatState: prevState })
      : [];

    let workingMessages = prompt.messages;
    const maxToolRounds = 4;

    for (let toolRound = 0; toolRound <= maxToolRounds; toolRound++) {
      let attempt = 0;
      let pendingCalls = [];
      let roundDone = false;

      while (!roundDone) {
        let roundTextEmitted = false;
        try {
          for await (const ev of activeProvider.stream({
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            model: settings.model,
            temperature: settings.temperature,
            maxTokens: settings.maxTokens,
            headers: settings.headers,
            promptCache: settings.promptCacheMode === 'auto',
            tools: availableTools.length ? availableTools : undefined,
            messages: workingMessages,
            signal,
          })) {
            if (ev.type === 'delta') {
              const clean = scrubLoneSurrogates(ev.text);
              if (clean) {
                roundTextEmitted = true;
                raw += clean;
                yield { type: 'delta', text: clean };
              }
            } else if (ev.type === 'reasoning') {
              if (reasoning.length < 16_000) reasoning += ev.text;
              yield { type: 'reasoning', text: ev.text };
            } else if (ev.type === 'tool_calls' && Array.isArray(ev.calls)) {
              pendingCalls.push(...ev.calls);
            } else if (ev.type === 'usage') {
              usage = ev.usage;
              yield { type: 'usage', usage: ev.usage };
            } else if (ev.type === 'done' && ev.truncated) {
              truncated = true;
            }
          }
          roundDone = true;
        } catch (err) {
          aborted = signal?.aborted === true || err?.name === 'AbortError' || /中止/.test(err?.message ?? '');
          if (!aborted && settings.retryOnFailure !== false && !roundTextEmitted && toolRound === 0) {
            attempt += 1;
            const kind = classifyError(err, { aborted });
            const decision = decideRetry(kind, attempt);
            if (decision.action === 'retry') {
              yield { type: 'retry', attempt, delayMs: decision.delayMs, reason: decision.reason };
              await new Promise((r) => setTimeout(r, decision.delayMs));
              if (signal?.aborted) { aborted = true; failure = err; break; }
              continue;
            }
          }
          failure = err;
          break;
        }
      }

      if (failure || aborted || !pendingCalls.length || toolRound >= maxToolRounds) break;

      // 执行模型请求的工具并把结果回填下一轮上下文
      yield { type: 'tool', phase: 'call', calls: pendingCalls };
      const toolMsgs = [];
      for (const tc of pendingCalls) {
        const result = await this.tools.execute(tc, { chatId, characterId, settings, chatState: prevState });
        const serialized = JSON.stringify(result);
        toolTrace.push({
          id: tc.id,
          name: tc.function?.name ?? '',
          arguments: tc.function?.arguments ?? '{}',
          result,
        });
        toolMsgs.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function?.name ?? '',
          content: serialized,
        });
      }
      yield { type: 'tool', phase: 'result', results: toolTrace.slice(-pendingCalls.length) };
      workingMessages = [
        ...workingMessages,
        { role: 'assistant', content: raw || '', tool_calls: pendingCalls },
        ...toolMsgs,
      ];
      raw = '';
    }

    // ---- 状态块 + 表情标签提取 --------------------------------------------
    let body = raw.trim();
    let stateInfo = null;
    let stateFound = false;
    let stateExtracted = false;

    if (spec) {
      const parsed = splitState(raw);
      let patch = parsed.patch;
      stateFound = parsed.found;

      if (!aborted && !stateFound && body) {
        try {
          const aux = resolveAuxSettings(settings);
          const res = await this.providerFor(aux).complete({
            baseUrl: aux.baseUrl,
            apiKey: aux.apiKey,
            model: aux.model,
            headers: aux.headers,
            messages: buildExtractMessages(spec, body, prevState),
            maxTokens: 1600,
          });
          const obj = parseExtractResult(res?.text);
          if (obj) {
            patch = obj;
            stateFound = true;
            stateExtracted = true;
          }
        } catch { /* 补抽失败不算错误：正文已经写完了 */ }
      }

      const merged = mergeState(prevState, patch, spec);
      if (replaceTarget) {
        chats.updateChat(this.db, chatId, { state: merged.state });
      } else if (Object.keys(merged.applied).length) {
        chats.mergeChatState(this.db, chatId, merged.applied);
      }
      body = parsed.body;
      stateInfo = {
        found: stateFound,
        extracted: stateExtracted,
        patch,
        applied: merged.applied,
        dropped: merged.dropped,
        warnings: merged.warnings,
        state: merged.state,
      };
    } else if (replaceTarget) {
      chats.updateChat(this.db, chatId, { state: prevState });
    }

    const exprResult = extractMood(body, expressions ?? {});
    if (exprResult.body !== body) body = exprResult.body;
    if (exprResult.mood) {
      yield { type: 'mood', mood: exprResult.mood, url: exprResult.url, characterId };
    }

    const sceneResult = extractSceneImages(body, sceneMedia ?? [], {
      maxImages: 4,
      allowHeuristic: !!multiImageReply,
    });
    if (sceneResult.body !== body) body = sceneResult.body;
    if (sceneResult.images.length) {
      yield { type: 'scene_images', images: sceneResult.images, characterId };
    }

    const estTotal = prompt?.report?.estimatedTokens || 0;
    const actualPrompt = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
    const segmentBreakdown = (actualPrompt > 0 && estTotal > 0 && Array.isArray(prompt?.report?.segments))
      ? Object.fromEntries(prompt.report.segments.map((s) => [
        s.key,
        s.kept ? Math.round((s.tokens / estTotal) * actualPrompt) : 0,
      ]))
      : null;

    const meta = {
      model: settings.model,
      usage,
      ...(segmentBreakdown ? { segmentBreakdown } : {}),
      ms: Date.now() - startedAt,
      aborted,
      ...(truncated ? { truncated: true } : {}),
      ...(reasoning.trim() ? { reasoning: reasoning.trim() } : {}),
      ...(spec ? { stateFound, stateExtracted } : {}),
      ...(exprResult.mood ? { mood: exprResult.mood } : {}),
      ...(sceneResult.images.length ? { sceneImages: sceneResult.images } : {}),
      ...(directorPlan ? { director: directorPlan } : {}),
      ...(toolTrace.length ? { toolCalls: toolTrace } : {}),
      ...(failure && !aborted ? { error: failure.message } : {}),
    };

    let assistant = null;
    if (replaceTarget) {
      const hasOutput = !!(body || (stateInfo && Object.keys(stateInfo.applied).length));
      if (hasOutput) {
        const variants = [
          ...replaceTarget.existingVariants,
          {
            body,
            raw: raw.trim() || null,
            statePatch: stateInfo ? stateInfo.applied : null,
            model: settings.model,
            ms: meta.ms,
          },
        ];
        assistant = messages.updateMessage(this.db, replaceTarget.target.id, {
          body,
          raw: raw.trim() || null,
          statePatch: stateInfo ? stateInfo.applied : null,
          meta: {
            ...(replaceTarget.target.meta ?? {}),
            ...meta,
            variants,
            variantIndex: variants.length - 1,
          },
        });
      } else {
        this._afterRollback(chatId, { stateOnly: true });
        assistant = replaceTarget.target;
      }
    } else if (appendTo) {
      const combinedBody = `${appendTo.body ?? ''}${body}`;
      const combinedRaw = `${appendTo.raw ?? appendTo.body ?? ''}${raw.trim()}`;
      const prevImgs = Array.isArray(appendTo.meta?.sceneImages) ? appendTo.meta.sceneImages : [];
      const mergedImgs = [...prevImgs];
      for (const img of sceneResult.images) {
        if (!mergedImgs.some((x) => x.url === img.url)) mergedImgs.push(img);
      }
      assistant = messages.updateMessage(this.db, appendTo.id, {
        body: combinedBody,
        raw: combinedRaw || null,
        ...(stateInfo && Object.keys(stateInfo.applied).length
          ? { statePatch: { ...(appendTo.state_patch ?? {}), ...stateInfo.applied } }
          : {}),
        meta: {
          ...(appendTo.meta ?? {}),
          ...meta,
          ...(mergedImgs.length ? { sceneImages: mergedImgs.slice(0, 6) } : {}),
          continued: true,
        },
      });
    } else if (body || (stateInfo && Object.keys(stateInfo.applied).length)) {
      assistant = messages.appendMessage(this.db, {
        chatId,
        role: 'assistant',
        characterId: characterId || null,
        speakerName: speakerName || '',
        body,
        raw: raw.trim() || null,
        statePatch: stateInfo ? stateInfo.applied : null,
        meta,
      });
    }

    if (assistant) {
      this.plugins.runHook('message:added', { message: publicMessage(assistant), chatId }, { chatId, characterId }).catch(() => {});
    }

    if (failure && !aborted) {
      yield { type: 'error', message: failure.message ?? '生成失败', status: failure.status ?? 0 };
    }
    if (stateInfo) yield { type: 'state', ...stateInfo };
    yield { type: 'message', message: publicMessage(assistant), aborted };

    this.memory.maybeCompact(chatId);
    this.scheduleVectorIndex(chatId);

    yield { type: 'done', aborted, truncated, usage };
  }
}

export function openChatService(opts = {}) {
  return new ChatService(opts);
}
