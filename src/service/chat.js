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
import { buildPrompt } from '../core/prompt.js';
import {
  widgetSpec, splitState, mergeState, buildStateProtocol,
  buildExtractMessages, parseExtractResult, stateSummary,
} from '../core/state.js';
import { getProvider } from '../providers/index.js';
import { loadSettings, runtimeSettings } from './settings.js';
import { MemoryService } from './memory.js';

function publicMessage(m) {
  if (!m) return null;
  return {
    id: m.id,
    chatId: m.chat_id,
    role: m.role,
    body: m.body,
    raw: m.raw,
    statePatch: m.state_patch,
    meta: m.meta,
    createdAt: m.created_at,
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
    facts,
    states,
  };
}

export class ChatService {
  /**
   * @param {{library: import('./library.js').Library, dataDir?:string,
   *          settings?:object, provider?:{stream:Function, complete:Function}}} opts
   */
  constructor({ library, dataDir, settings, provider } = {}) {
    if (!library) throw new Error('ChatService 需要 library');
    this.library = library;
    this.dataDir = dataDir ?? library.dataDir;
    this._settings = settings ?? null;
    this._provider = provider ?? null;
    // 记忆压缩器持有本服务（用它的 db / provider / runtime 设置），不反向持有
    this.memory = new MemoryService(this);
  }

  get db() {
    return this.library.store.db;
  }

  get settings() {
    return this._settings ?? loadSettings({ dataDir: this.dataDir });
  }

  get provider() {
    if (this._provider) return this._provider;
    // 注意：provider 名字也要过 runtimeSettings，否则 CAVEDUCK_PROVIDER=fake 之类的覆盖不生效
    return getProvider(runtimeSettings(this.settings).provider);
  }

  /** 全局设置 + 会话覆盖项 + 环境变量。 */
  runtime(chat) {
    // chat 是 getChat/listChats 的 hydrate 结果：覆盖项在 chat.settings（对象），
    // 不是 chat.settings_json（那是原始字符串，spread 出来会变成一堆字符下标）。
    const overrides = chat?.settings
      ?? (typeof chat?.settings_json === 'string' ? JSON.parse(chat.settings_json || '{}') : {});
    const merged = { ...this.settings, ...(overrides ?? {}) };
    return runtimeSettings(merged);
  }

  // -------------------------------------------------------------------------
  // 会话 CRUD
  // -------------------------------------------------------------------------
  createChat({ characterId, personalId = null, title = '', settings = {} } = {}) {
    const character = chars.getCharacter(this.db, characterId);
    if (!character) throw Object.assign(new Error('角色不存在'), { status: 404 });
    const chat = chats.createChat(this.db, { characterId, personalId, title, settings });
    return this.detail(chat.id);
  }

  listChats({ characterId } = {}) {
    return chats.listChats(this.db, { characterId }).map((c) => ({
      id: c.id,
      characterId: c.character_id,
      title: c.title,
      pinned: c.pinned,
      summary: c.summary,
      messageCount: c.message_count ?? 0,
      lastMessageAt: c.last_message_at ?? null,
      updatedAt: c.updated_at,
    }));
  }

  detail(id) {
    const chat = chats.getChat(this.db, id);
    if (!chat) return null;
    const character = chars.getCharacter(this.db, chat.character_id);
    const msgs = messages.listMessages(this.db, id, { limit: 200 });
    const spec = widgetSpec(character?.card);
    return {
      id: chat.id,
      characterId: chat.character_id,
      characterName: character?.name ?? '',
      avatarUrl: character?.avatar_path ? `/assets/${character.avatar_path.split('/').pop()}` : null,
      title: chat.title,
      pinned: chat.pinned,
      summary: chat.summary,
      state: chat.state ?? {},                       // hydrate 后的对象，不是 state_json 字符串
      stateSummary: stateSummary(spec, chat.state ?? {}),
      widget: spec ? {
        template: spec.template,
        labels: spec.labels,
        textVars: spec.textVars,
        stateVars: spec.stateVars,
        entryLabels: spec.entryLabels,
      } : null,
      settings: chat.settings ?? {},
      updatedAt: chat.updated_at,
      messages: msgs.map(publicMessage),
      counts: memories.memoryCounts(this.db, id),
      memory: this.memory.status(id),
    };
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

  // -------------------------------------------------------------------------
  // 组装
  // -------------------------------------------------------------------------
  /** 组装而不发送（提示词检查器 / 测试用）。 */
  prepare(chatId, input, { settingsOverride = {} } = {}) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
    const character = chars.getCharacter(this.db, chat.character_id);
    if (!character) throw Object.assign(new Error('角色不存在'), { status: 404 });

    const settings = { ...this.runtime(chat), ...settingsOverride };
    const personal = chat.personal_id
      ? chars.getPersonal(this.db, chat.personal_id)
      : chars.getDefaultPersonal(this.db);

    const historyRows = messages.recentMessages(this.db, chatId, settings.historyLimit);
    const historyIds = new Set(historyRows.map((m) => m.id));
    const history = historyRows.map((m) => ({ role: m.role, content: m.body || m.raw || '' }));

    const hits = settings.retrieval
      ? search.searchMessages(this.db, input, { chatId, limit: settings.retrievalLimit })
        .filter((r) => !historyIds.has(r.id))
      : [];

    const spec = widgetSpec(character.card);
    const state = chat.state ?? {};   // 注意用 hydrate 后的对象，不要拿 state_json 字符串
    // 显式配了 stateProtocol 就用配置的，否则按卡的 widget 生成
    const stateProtocol = String(settings.stateProtocol ?? '').trim()
      ? settings.stateProtocol
      : buildStateProtocol(spec, state);

    const prompt = buildPrompt({
      card: character.card,
      world: chat.world ?? null,
      persona: personal ? { name: personal.name, persona: personal.persona } : null,
      memory: memoryForPrompt(this.db, chat, chatId),
      retrieval: hits,
      history,
      stateProtocol,
      input,
    }, { budget: settings.budget });

    return { chat, character, personal, settings, prompt, retrieval: hits, spec, state };
  }

  // -------------------------------------------------------------------------
  // 发送
  // -------------------------------------------------------------------------
  async *send({ chatId, input, signal, settingsOverride = {} }) {
    const text = String(input ?? '').trim();
    if (!text) throw Object.assign(new Error('消息不能为空'), { status: 400 });

    const { settings, prompt, spec, state: prevState } = this.prepare(chatId, text, { settingsOverride });

    // 先落用户消息：即使后面挂了，用户这条也在，不会出现「发了但没记录」
    const userMsg = messages.appendMessage(this.db, {
      chatId, role: 'user', body: text,
    });
    // 首条话给会话当标题；用户自己改过标题就不再动
    chats.maybeAutoTitle(this.db, chatId, text);
    yield { type: 'user', message: publicMessage(userMsg) };
    yield { type: 'prompt', report: prompt.report };

    const startedAt = Date.now();
    let raw = '';
    let usage = null;
    let aborted = false;
    let failure = null;

    try {
      for await (const ev of this.provider.stream({
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        temperature: settings.temperature,
        maxTokens: settings.maxTokens,
        messages: prompt.messages,
        signal,
      })) {
        if (ev.type === 'delta') {
          raw += ev.text;
          yield { type: 'delta', text: ev.text };
        } else if (ev.type === 'reasoning') {
          yield { type: 'reasoning', text: ev.text };
        } else if (ev.type === 'usage') {
          usage = ev.usage;
          yield { type: 'usage', usage: ev.usage };
        }
      }
    } catch (err) {
      aborted = signal?.aborted === true || err?.name === 'AbortError' || /中止/.test(err?.message ?? '');
      failure = err;
    }

    // ---- 状态块：先剥再存；模型漏写就非流式补抽一次 -------------------------
    let body = raw.trim();
    let stateInfo = null;
    let stateFound = false;
    let stateExtracted = false;

    if (spec) {
      const parsed = splitState(raw);
      let patch = parsed.patch;
      stateFound = parsed.found;

      if (!stateFound && body) {
        try {
          const res = await this.provider.complete({
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            model: settings.model,
            messages: buildExtractMessages(spec, body, prevState),
            maxTokens: 400,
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
      if (Object.keys(merged.applied).length) {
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
    }

    const meta = {
      model: settings.model,
      usage,
      ms: Date.now() - startedAt,
      aborted,
      ...(spec ? { stateFound, stateExtracted } : {}),
      ...(failure && !aborted ? { error: failure.message } : {}),
    };
    // 只有状态块、没有正文时也存：状态本身是有用信息，但 body 为空不参与检索
    const assistant = (body || (stateInfo && Object.keys(stateInfo.applied).length))
      ? messages.appendMessage(this.db, {
        chatId,
        role: 'assistant',
        body,
        raw: raw.trim() || null,
        statePatch: stateInfo ? stateInfo.applied : null,
        meta,
      })
      : null;

    if (failure && !aborted) {
      yield { type: 'error', message: failure.message ?? '生成失败', status: failure.status ?? 0 };
    }
    if (stateInfo) yield { type: 'state', ...stateInfo };
    yield { type: 'message', message: publicMessage(assistant), aborted };

    // 记忆压缩在 done 之前「启动」、在响应结束后继续跑：不占这一轮的响应时间，
    // 失败也不影响已生成内容。要等它完成用 chatService.memory.flush()。
    this.memory.maybeCompact(chatId);

    yield { type: 'done', aborted, usage };
  }
}

export function openChatService(opts = {}) {
  return new ChatService(opts);
}
