// 记忆服务：把 core/memory.js 的纯逻辑接到数据库与 provider 上。
//
// 触发时机：
//   1. 自动 —— 每次 send() 收尾后调 maybeCompact()（不阻塞当前轮回复，SSE 已发完）。
//   2. 手动 —— POST /api/chats/:id/compact（记忆面板上的「立即压缩」）。
//
// 失败语义：压缩失败只记录，不动 chat.summary、不动 compacted_through_id。
// 绝不会因为模型抽风而丢掉已有摘要 —— 宁可压不动，也不能把记忆写坏。
import * as chats from '../store/chats.js';
import * as memories from '../store/memories.js';
import { resolveAuxSettings } from './settings.js';
import {
  resolveOptions, shouldCompact, planCompaction, formatTranscript,
  buildCompactMessages, cleanSummary,
} from '../core/memory.js';

/** 用户能手动维护的记忆类型（summary 由压缩器独占）。 */
export const EDITABLE_KINDS = ['locked_note', 'key_moment', 'fact', 'character_state'];

export class MemoryService {
  /** @param {import('./chat.js').ChatService} chatService */
  constructor(chatService) {
    this.chatService = chatService;
    this._running = new Map();   // chatId -> Promise，防同一会话并发压缩
    this._pending = new Set();   // 后台压缩任务，flush() 等它们
  }

  get db() {
    return this.chatService.db;
  }

  // -------------------------------------------------------------------------
  // 状态与面板
  // -------------------------------------------------------------------------
  status(chatId) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) return null;
    const opts = resolveOptions(this.chatService.runtime(chat));
    const through = chat.compacted_through_id ?? 0;
    const uncompacted = this.db.prepare(
      "SELECT COUNT(*) AS n FROM message WHERE chat_id = ? AND id > ? AND body <> ''",
    ).get(chatId, through).n;

    return {
      summary: chat.summary ?? '',
      summaryChars: [...(chat.summary ?? '')].length,
      compactedThroughId: through,
      compactedAt: chat.compacted_at ?? null,
      uncompacted,
      threshold: opts.threshold,
      keepRecent: opts.keepRecent,
      enabled: opts.enabled,
      needsCompact: opts.enabled && shouldCompact({ uncompacted, keepRecent: opts.keepRecent }, opts),
      counts: memories.memoryCounts(this.db, chatId),
    };
  }

  /** 面板列表：按 kind 分组，附带压缩状态。 */
  panel(chatId) {
    const st = this.status(chatId);
    if (!st) return null;
    const items = memories.listMemories(this.db, chatId).map((m) => ({
      id: m.id,
      kind: m.kind,
      content: m.content,
      pinned: m.pinned,
      meta: m.meta,
      createdAt: m.created_at,
    }));
    return {
      ...st,
      items,
      kinds: EDITABLE_KINDS,
    };
  }

  add(chatId, { kind, content = '', pinned = false, meta = {} } = {}) {
    if (!EDITABLE_KINDS.includes(kind)) {
      throw Object.assign(new Error(`只能手动添加：${EDITABLE_KINDS.join(' / ')}`), { status: 400 });
    }
    if (!String(content).trim()) {
      throw Object.assign(new Error('记忆内容不能为空'), { status: 400 });
    }
    if (!chats.getChat(this.db, chatId)) return null;
    const row = memories.addMemory(this.db, {
      chatId, kind, content: String(content).trim(), pinned, meta,
    });
    return this._public(row);
  }

  update(id, patch = {}) {
    const cur = memories.getMemory(this.db, Number(id));
    if (!cur) return null;
    if (patch.kind !== undefined && !EDITABLE_KINDS.includes(patch.kind)) {
      throw Object.assign(new Error(`不能改成：${patch.kind}`), { status: 400 });
    }
    if (patch.content !== undefined && !String(patch.content).trim()) {
      throw Object.assign(new Error('记忆内容不能为空'), { status: 400 });
    }
    const row = memories.updateMemory(this.db, Number(id), {
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.content !== undefined ? { content: String(patch.content).trim() } : {}),
      ...(patch.pinned !== undefined ? { pinned: !!patch.pinned } : {}),
    });
    return this._public(row);
  }

  remove(id) {
    return memories.deleteMemory(this.db, Number(id));
  }

  _public(row) {
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      content: row.content,
      pinned: row.pinned,
      meta: row.meta,
      createdAt: row.created_at,
    };
  }

  // -------------------------------------------------------------------------
  // 压缩
  // -------------------------------------------------------------------------
  /**
   * 压缩一次。
   * @param {string} chatId
   * @param {{force?:boolean, signal?:AbortSignal}} opts
   * @returns {Promise<{ok:boolean, skipped?:string, reason?:string, compressed?:number,
   *   summary?:string, summaryChars?:number, cutId?:number}>}
   */
  async compact(chatId, { force = false, signal } = {}) {
    const existing = this._running.get(chatId);
    if (existing) return existing;   // 同一会话串行：并发压缩会把摘要写乱

    const job = this._compact(chatId, { force, signal })
      .finally(() => this._running.delete(chatId));
    this._running.set(chatId, job);
    return job;
  }

  async _compact(chatId, { force, signal }) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) return { ok: false, reason: '会话不存在' };

    const opts = resolveOptions(this.chatService.runtime(chat));
    if (!opts.enabled && !force) return { ok: true, skipped: 'disabled' };

    const through = chat.compacted_through_id ?? 0;
    const startSummary = String(chat.summary ?? '');
    const rows = this.db.prepare(`
      SELECT id, role, body FROM message
       WHERE chat_id = ? AND id > ? AND body <> ''
       ORDER BY id
    `).all(chatId, through);

    const status = shouldCompact({ uncompacted: rows.length, keepRecent: opts.keepRecent },
      { threshold: opts.threshold, force });
    // force 时即使低于阈值也继续；真正压不动会在 planCompaction 里返回 not_enough_messages
    if (!status && !force) return { ok: true, skipped: 'below_threshold' };

    const plan = planCompaction(rows, opts);
    if (!plan) return { ok: true, skipped: 'not_enough_messages' };

    const transcript = formatTranscript(plan.old, opts);
    if (!transcript.trim()) return { ok: true, skipped: 'empty_transcript' };

    const settings = resolveAuxSettings(this.chatService.runtime(chat));
    let text = '';
    try {
      const res = await this.chatService.providerFor(settings).complete({
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        headers: settings.headers,
        messages: buildCompactMessages({
          summary: chat.summary, transcript, maxChars: opts.summaryMaxChars,
        }),
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        signal,
      });
      text = res?.text ?? '';
    } catch (err) {
      return { ok: false, reason: `模型调用失败：${err?.message ?? err}` };
    }

    const summary = cleanSummary(text, { maxChars: opts.summaryMaxChars });
    if (!summary) return { ok: false, reason: '摘要是空的或太短' };

    // 落库：先校验并发/回滚 TOCTOU（await 期间是否被删消息/回滚/重压缩），再写摘要 + 归档 + 推进切点
    this.chatService.db.exec('BEGIN');
    try {
      const curChat = chats.getChat(this.db, chatId);
      const cutRow = this.db.prepare('SELECT id FROM message WHERE id = ? AND chat_id = ?').get(plan.cutId, chatId);
      if (!curChat || !cutRow
        || (curChat.compacted_through_id ?? 0) !== through
        || String(curChat.summary ?? '') !== startSummary) {
        this.db.exec('ROLLBACK');
        return { ok: true, skipped: 'stale_after_rollback' };
      }
      memories.rotateSummary(this.db, chatId, summary, {
        archive: true,
        dropKeyMoments: false,   // key_moment 是用户/AI 单独维护的，压缩不该吞掉它
        compactedThroughId: plan.cutId,
      });
      this.db.prepare('UPDATE chat SET compacted_through_id = ?, compacted_at = ? WHERE id = ?')
        .run(plan.cutId, Date.now(), chatId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      return { ok: false, reason: `写库失败：${err?.message ?? err}` };
    }

    return {
      ok: true,
      compressed: plan.old.length,
      kept: plan.keptCount,
      cutId: plan.cutId,
      summary,
      summaryChars: [...summary].length,
    };
  }

  /**
   * 自动压缩：够阈值才跑，返回后台任务（没有触发时返回 null）。
   * 调用方不需要等；要等就用 flush()。
   */
  maybeCompact(chatId) {
    const st = this.status(chatId);
    if (!st?.needsCompact) return null;
    const job = this.compact(chatId).catch(() => ({ ok: false, reason: 'unexpected' }));
    this._pending.add(job);
    job.finally(() => this._pending.delete(job));
    return job;
  }

  /** 等所有后台压缩结束（测试 / 优雅关闭用）。 */
  async flush() {
    while (this._pending.size) {
      await Promise.allSettled([...this._pending]);
    }
  }

  /** 把所有未压缩的消息都压完（导入老会话后的「补齐」）。 */
  async catchUp(chatId, { maxRounds = 20 } = {}) {
    const rounds = [];
    for (let i = 0; i < maxRounds; i++) {
      const st = this.status(chatId);
      if (!st || st.uncompacted <= st.keepRecent) break;
      const res = await this.compact(chatId, { force: true });
      rounds.push(res);
      if (!res.ok || res.skipped) break;
    }
    return rounds;
  }

  /** 提示词里实际会注入的记忆（与 ChatService.prepare 同源）。 */
  promptMemory(chatId) {
    const chat = chats.getChat(this.db, chatId);
    if (!chat) return null;
    const bundle = memories.memoryBundle(this.db, chatId);
    return {
      summary: chat.summary ?? '',
      summaryChars: [...(chat.summary ?? '')].length,
      locked: bundle.lockedNotes,
      keyMoments: bundle.keyMoments,
      facts: bundle.facts,
      factList: bundle.factList ?? [],
      pinned: bundle.pinned,
      states: bundle.characterStates.length,
    };
  }
}
