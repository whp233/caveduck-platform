// 向量记忆服务：把消息/记忆建成 embedding 索引，并提供语义召回。
//
// 关键取舍：
//   1. **索引是增量且可中断的**。每次只补 limit 条，剩下的留到下一轮；
//      导入 105 轮旧会话时不会在第一次发消息时卡 30 秒。
//   2. **按模型分区**。换 embedding 模型后旧索引还在，切回来直接复用；
//      同一个库可以同时存 qwen3-embedding-8b 与 text-embedding-3-small 的索引。
//   3. **失败不致命**。任何网络/解析错误只记 lastError，检索退回 FTS。
//   4. **向量只用于召回，不用于生成**。命中的还是原文，提示词里看到的是消息 body。
import * as store from '../store/embeddings.js';
import { embed, chunkTexts, embeddingsEndpoint, EmbeddingError } from '../providers/embeddings.js';
import { hashText, cosine, topK, decodeVector } from '../core/vector.js';
import { collectLoreEntries, evaluateLoreCondition } from '../core/lorebook.js';

export class VectorService {
  /** @param {import('./chat.js').ChatService} chatService */
  constructor(chatService, { fetchImpl = null } = {}) {
    this.chatService = chatService;
    this.fetchImpl = fetchImpl;
    this.lastError = null;
    this._indexing = new Map();   // chatId -> Promise，防同一会话并发重建
  }

  /** 测试/离线用：换掉底层 fetch，不碰全局。 */
  setFetchImpl(fn) {
    this.fetchImpl = fn ?? null;
    return this;
  }

  get db() {
    return this.chatService.db;
  }

  /** 向量模型配置。baseUrl 空时复用聊天 base（同一网关的 /embeddings）。 */
  config(settings = null) {
    const s = settings ?? this.chatService.runtime(null);
    const baseUrl = String(s.embeddingBaseUrl ?? '').trim() || String(s.baseUrl ?? '').trim();
    const model = String(s.embeddingModel ?? '').trim() || 'qwen3-embedding-8b';
    const endpoint = embeddingsEndpoint(baseUrl);
    // 按 model + 规范化 endpoint 做分桶键，避免跨服务复用同名模型的不同向量空间
    const profileModel = endpoint ? `${model}@${hashText(endpoint.toLowerCase())}` : model;
    return {
      enabled: !!s.embedding,
      model,
      profileModel,
      baseUrl,
      endpoint,
      apiKey: String(s.embeddingApiKey ?? '').trim() || String(s.apiKey ?? ''),
      headers: s.headers ?? {},
      batch: Math.max(1, Math.min(64, Number(s.embeddingBatch) || 16)),
      timeoutMs: Math.max(2000, Number(s.embeddingTimeoutMs) || 20_000),
    };
  }

  async embedTexts(texts, settings = null) {
    const cfg = this.config(settings);
    if (!cfg.enabled) throw new EmbeddingError('向量记忆未开启（settings.embedding = false）');
    if (!cfg.baseUrl) throw new EmbeddingError('没有向量接口地址：填 embeddingBaseUrl，或复用聊天 baseUrl');
    const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '')).filter((t) => t.trim());
    if (!list.length) return { vectors: [], dim: 0, model: cfg.model };

    const vectors = [];
    let dim = 0;
    for (const batch of chunkTexts(list, cfg.batch)) {
      const res = await embed({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        headers: cfg.headers,
        model: cfg.model,
        input: batch,
        timeoutMs: cfg.timeoutMs,
        fetchImpl: this.fetchImpl ?? globalThis.fetch,
      });
      vectors.push(...res.vectors);
      dim = res.dim;
    }
    return { vectors, dim, model: cfg.model };
  }

  /**
   * 增量补索引。返回还差多少条，前端可以显示「已索引 120/210」。
   */
  async indexChat(chatId, {
    force = false, limit = 192, settings = null, includeMemories = true,
  } = {}) {
    const cfg = this.config(settings);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', indexed: 0, memIndexed: 0, remaining: 0 };
    if (!cfg.baseUrl) return { ok: false, reason: 'no-base-url', indexed: 0, memIndexed: 0, remaining: 0 };

    const prev = this._indexing.get(chatId);
    if (prev) return prev;

    const job = this._indexChatInner(chatId, { force, limit, cfg, includeMemories });
    this._indexing.set(chatId, job);
    try {
      return await job;
    } finally {
      this._indexing.delete(chatId);
    }
  }

  async _indexChatInner(chatId, { force, limit, cfg, includeMemories }) {
    const model = cfg.profileModel;
    const errors = [];
    let indexed = 0;

    const msgRows = store.messageRowsForIndex(this.db, chatId, model);
    const stale = msgRows.filter((r) => force || r.indexed_hash !== hashText(r.body));
    const target = stale.slice(0, Math.max(1, limit));

    for (const batch of chunkTexts(target, cfg.batch)) {
      try {
        const res = await embed({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          headers: cfg.headers,
          model: cfg.model,
          input: batch.map((r) => r.body),
          timeoutMs: cfg.timeoutMs,
          fetchImpl: this.fetchImpl ?? globalThis.fetch,
        });
        batch.forEach((row, i) => {
          store.upsertEmbedding(this.db, {
            kind: 'message',
            ownerId: row.id,
            chatId,
            model,
            vec: res.vectors[i],
            textHash: hashText(row.body),
            dim: res.dim,
          });
        });
        indexed += batch.length;
      } catch (err) {
        this.lastError = err?.message ?? String(err);
        errors.push(this.lastError);
        break;
      }
    }

    let memIndexed = 0;
    let memRemaining = 0;
    if (includeMemories) {
      const memRows = store.memoryRowsForIndex(this.db, chatId, model);
      const staleMem = memRows.filter((r) => force || r.indexed_hash !== hashText(r.content));
      memRemaining = Math.max(0, staleMem.length);
      for (const batch of chunkTexts(staleMem.slice(0, Math.max(1, limit)), cfg.batch)) {
        try {
          const res = await embed({
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            headers: cfg.headers,
            model: cfg.model,
            input: batch.map((r) => r.content),
            timeoutMs: cfg.timeoutMs,
            fetchImpl: this.fetchImpl ?? globalThis.fetch,
          });
          batch.forEach((row, i) => {
            store.upsertEmbedding(this.db, {
              kind: 'memory',
              ownerId: row.id,
              chatId,
              model,
              vec: res.vectors[i],
              textHash: hashText(row.content),
              dim: res.dim,
            });
          });
          memIndexed += batch.length;
        } catch (err) {
          this.lastError = err?.message ?? String(err);
          errors.push(this.lastError);
          break;
        }
      }
      memRemaining = Math.max(0, memRemaining - memIndexed);
    }

    return {
      ok: errors.length === 0,
      indexed,
      memIndexed,
      remaining: Math.max(0, stale.length - indexed),
      memRemaining,
      model: cfg.model,
      errors,
    };
  }

  /** 为角色卡与共享世界书的非恒常条目建立语义向量索引（内容哈希变更即自动重算）。 */
  async indexLore({
    card = null, cardId = '', world = null, force = false, limit = 64, settings = null,
  } = {}) {
    const cfg = this.config(settings);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', indexed: 0, remaining: 0 };
    if (!cfg.baseUrl) return { ok: false, reason: 'no-base-url', indexed: 0, remaining: 0 };

    const entries = collectLoreEntries(card, world)
      .filter((e) => !e.constant && e.content)
      .map((e, i) => {
        const scope = e.source === 'world' ? `world:${world?.id || 'shared'}` : `card:${cardId || 'local'}`;
        const ownerId = `${scope}:${e.uid ?? e.id ?? i}`;
        const embedText = [e.name, e.keys?.join(', '), e.content].filter(Boolean).join('\n');
        return { entry: e, scope, ownerId, embedText, hash: hashText(embedText) };
      });
    if (!entries.length) return { ok: true, indexed: 0, remaining: 0, model: cfg.model };

    const stale = entries.filter((item) => {
      if (force) return true;
      const existing = store.getEmbedding(this.db, 'lore', item.ownerId, cfg.profileModel);
      return !existing || existing.text_hash !== item.hash;
    });
    const target = stale.slice(0, Math.max(1, limit));
    let indexed = 0;
    const errors = [];
    for (const batch of chunkTexts(target, cfg.batch)) {
      try {
        const res = await embed({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          headers: cfg.headers,
          model: cfg.model,
          input: batch.map((b) => b.embedText),
          timeoutMs: cfg.timeoutMs,
          fetchImpl: this.fetchImpl ?? globalThis.fetch,
        });
        batch.forEach((item, idx) => {
          store.upsertEmbedding(this.db, {
            kind: 'lore',
            ownerId: item.ownerId,
            chatId: item.scope,
            model: cfg.profileModel,
            vec: res.vectors[idx],
            textHash: item.hash,
            dim: res.dim,
          });
        });
        indexed += batch.length;
      } catch (err) {
        this.lastError = err?.message ?? String(err);
        errors.push(this.lastError);
        break;
      }
    }
    return {
      ok: errors.length === 0,
      indexed,
      remaining: Math.max(0, stale.length - indexed),
      model: cfg.model,
      entries,
      errors,
    };
  }

  /** 语义检索世界书条目（自动增量补齐缺失条目的向量，不命中恒常条目，按 condition 门控）。 */
  async searchLore({
    card = null, cardId = '', world = null, texts = [], limit = 4, settings = null, minScore = 0.25,
    state = {}, vars = {},
  } = {}) {
    const cfg = this.config(settings);
    if (!cfg.enabled) return [];
    const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '').trim()).filter(Boolean);
    if (!list.length) return [];

    const idxRes = await this.indexLore({ card, cardId, world, settings, limit: 64 });
    const entries = (idxRes.entries ?? []).filter((item) => evaluateLoreCondition(item.entry, { state, vars }));
    if (!entries.length) return [];

    const { vectors } = await this.embedTexts(list, settings);
    if (!vectors.length) return [];

    const scored = [];
    for (const item of entries) {
      const row = store.getEmbedding(this.db, 'lore', item.ownerId, cfg.profileModel);
      if (!row) continue;
      const vec = decodeVector(row.vec);
      let best = -1;
      for (const q of vectors) {
        if (q.length !== vec.length) continue;
        const c = cosine(q, vec);
        if (c > best) best = c;
      }
      if (best >= minScore) {
        scored.push({ id: item.ownerId, score: best, item });
      }
    }
    return topK(scored, limit).map(({ item, score }) => ({
      name: item.entry.name || item.entry.keys?.[0] || `语义条目 #${item.entry.id}`,
      content: item.entry.content,
      constant: false,
      matchedKeys: ['~语义召回'],
      source: item.entry.source,
      position: item.entry.position === 'after_history' ? 'after_history' : 'before_char',
      ...(item.entry.condition ? { condition: item.entry.condition } : {}),
      score,
    }));
  }

  /** 清理非当前模型/配置分桶的过期向量索引。 */
  pruneStaleModels({ chatId = null, settings = null } = {}) {
    const cfg = this.config(settings);
    const res = store.pruneOtherModels(this.db, { keepModel: cfg.profileModel, chatId });
    return { deleted: res.deleted, keepModel: cfg.model, profileModel: cfg.profileModel };
  }

  /** 语义搜消息。返回形状与 store/search.js 的 searchMessages 对齐（多一个 source）。 */
  async searchMessages(chatId, texts, { limit = 8, settings = null, minScore = 0.15 } = {}) {
    const cfg = this.config(settings);
    if (!cfg.enabled) return [];
    const rows = store.listEmbeddings(this.db, { kind: 'message', chatId, model: cfg.profileModel });
    if (!rows.length) return [];

    const { vectors } = await this.embedTexts(texts, settings);
    if (!vectors.length) return [];

    const liveIds = new Set(
      this.db.prepare('SELECT id FROM message WHERE chat_id = ?').all(chatId).map((m) => Number(m.id)),
    );
    const scored = rows.map((row) => {
      let best = -1;
      const vec = decodeVector(row.vec);
      for (const q of vectors) {
        if (q.length !== vec.length) continue;
        const c = cosine(q, vec);
        if (c > best) best = c;
      }
      return { id: Number(row.owner_id), score: best };
    }).filter((x) => Number.isFinite(x.id) && liveIds.has(x.id) && x.score >= minScore);

    const top = topK(scored, limit);
    if (!top.length) return [];
    const ids = top.map((t) => t.id);
    const msgs = this.db.prepare(
      `SELECT id, chat_id, role, body, created_at FROM message WHERE id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids);
    const byId = new Map(msgs.map((m) => [m.id, m]));
    return top
      .map((t) => ({ ...(byId.get(t.id) ?? {}), score: t.score, source: 'vector' }))
      .filter((m) => m.body);
  }

  /** 语义搜「旧记忆」（key_moment / summary 归档）。 */
  async searchMemories(chatId, texts, { limit = 3, settings = null, minScore = 0.2 } = {}) {
    const cfg = this.config(settings);
    if (!cfg.enabled) return [];
    const rows = store.listEmbeddings(this.db, { kind: 'memory', chatId, model: cfg.profileModel });
    if (!rows.length) return [];

    const { vectors } = await this.embedTexts(texts, settings);
    if (!vectors.length) return [];

    const liveMemIds = new Set(
      this.db.prepare('SELECT id FROM memory WHERE chat_id = ?').all(chatId).map((m) => Number(m.id)),
    );
    const scored = rows.map((row) => {
      let best = -1;
      const vec = decodeVector(row.vec);
      for (const q of vectors) {
        if (q.length !== vec.length) continue;
        const c = cosine(q, vec);
        if (c > best) best = c;
      }
      return { id: Number(row.owner_id), score: best };
    }).filter((x) => Number.isFinite(x.id) && liveMemIds.has(x.id) && x.score >= minScore);

    const top = topK(scored, limit);
    if (!top.length) return [];
    const ids = top.map((t) => t.id);
    const mems = this.db.prepare(
      `SELECT id, chat_id, kind, content, created_at FROM memory WHERE id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids);
    const byId = new Map(mems.map((m) => [m.id, m]));
    return top
      .map((t) => ({ ...(byId.get(t.id) ?? {}), score: t.score, source: 'vector-memory', body: byId.get(t.id)?.content ?? '' }))
      .filter((m) => m.body);
  }

  /** 只读统计，不发网络请求。设置页/会话详情随时可调。 */
  status({ chatId = null, settings = null } = {}) {
    const cfg = this.config(settings);
    const model = cfg.model;
    const profileModel = cfg.profileModel;
    const count = (sql, ...args) => this.db.prepare(sql).get(...args)?.n ?? 0;
    const modelCounts = store.listModelCounts(this.db, { chatId });
    const staleCount = modelCounts
      .filter((r) => r.model !== profileModel)
      .reduce((sum, r) => sum + Number(r.count ?? 0), 0);

    if (chatId) {
      const msgTotal = count("SELECT COUNT(*) AS n FROM message WHERE chat_id = ? AND body <> ''", chatId);
      const msgIndexed = store.embeddingStats(this.db, { kind: 'message', chatId, model: profileModel }).n;
      const memTotal = count(
        `SELECT COUNT(*) AS n FROM memory WHERE chat_id = ? AND kind IN (${store.VECTOR_MEMORY_KINDS.map(() => '?').join(',')}) AND content <> ''`,
        chatId, ...store.VECTOR_MEMORY_KINDS,
      );
      const memIndexed = store.embeddingStats(this.db, { kind: 'memory', chatId, model: profileModel }).n;
      return {
        enabled: cfg.enabled, model, profileModel, endpoint: cfg.endpoint,
        messages: { total: msgTotal, indexed: msgIndexed, missing: Math.max(0, msgTotal - msgIndexed) },
        memories: { total: memTotal, indexed: memIndexed, missing: Math.max(0, memTotal - memIndexed) },
        lore: { indexed: store.embeddingStats(this.db, { kind: 'lore', model: profileModel }).n },
        staleCount,
        modelCounts,
        lastError: this.lastError,
      };
    }

    return {
      enabled: cfg.enabled, model, profileModel, endpoint: cfg.endpoint,
      messages: { indexed: store.embeddingStats(this.db, { kind: 'message', model: profileModel }).n },
      memories: { indexed: store.embeddingStats(this.db, { kind: 'memory', model: profileModel }).n },
      lore: { indexed: store.embeddingStats(this.db, { kind: 'lore', model: profileModel }).n },
      staleCount,
      modelCounts,
      lastError: this.lastError,
    };
  }
}
