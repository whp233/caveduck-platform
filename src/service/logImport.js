// 把 Caveduck 的 chatlogs 搬进本地会话。
//
// 与「提卡」分开：提卡只关心卡的 12 段设定，历史对话是另一条数据流。
// 这里只做纯落库，网络分页在 puller.pullChatlogs 里。
//
// 状态处理：
//   - 每轮 assistant 的 creator_widget_value 存成 message.state_patch，
//     之后重放/重生成时状态能回到正确的那一轮；
//   - 最新快照直接写进 chat.state（打开会话就能看到正确的状态栏）；
//   - inline_long_term_memory 写进 chat.summary，并把压缩进度停在最近 12 条之前，
//     这样「105 轮」不会一次性全塞进提示词。
import * as chats from '../store/chats.js';
import * as messages from '../store/messages.js';
import * as memories from '../store/memories.js';

/** 'PM 8:05' / '8:05' -> '20:05'；认不出来原样返回。 */
export function normalizeTime(value) {
  const s = String(value ?? '').trim();
  const m12 = /^(AM|PM)\s*(\d{1,2}):(\d{2})$/i.exec(s);
  if (m12) {
    let h = Number(m12[2]);
    const min = m12[3];
    if (/^PM$/i.test(m12[1]) && h < 12) h += 12;
    if (/^AM$/i.test(m12[1]) && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${min}`;
  }
  const m24 = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m24) return `${String(Number(m24[1])).padStart(2, '0')}:${m24[2]}`;
  return s;
}

/** 状态快照清洗：TIME 转 24 小时制，AFF_* 转数字，空值丢掉。 */
export function normalizeWidgetValues(values = {}) {
  const out = {};
  for (const [key, raw] of Object.entries(values ?? {})) {
    if (raw === null || raw === undefined || raw === '') continue;
    if (key === 'TIME') out[key] = normalizeTime(raw);
    else if (/^AFF_/.test(key) && /^-?\d+$/.test(String(raw).trim())) out[key] = Number(raw);
    else if (typeof raw === 'string' && raw.trim().length > 600) out[key] = raw.trim().slice(0, 600);
    else out[key] = typeof raw === 'object' ? raw : String(raw);
  }
  return out;
}

/**
 * @param {{db:any, chatId:string, turns:Array<object>, latest?:object, keepRecent?:number}} opts
 */
export function importCaveduckTurns({ db, chatId, turns = [], latest = {}, keepRecent = 12 } = {}) {
  const chat = chats.getChat(db, chatId);
  if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
  const list = [...(Array.isArray(turns) ? turns : [])]
    .filter((t) => t && (String(t.assistant ?? '').trim() || String(t.user ?? '').trim()))
    .sort((a, b) => (Number(a.chatCount) || 0) - (Number(b.chatCount) || 0)
      || (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));

  const insertedIds = [];
  let lastAt = 0;
  for (const turn of list) {
    const ts = Date.parse(turn.createdAt) || Date.now();
    lastAt = Math.max(lastAt, ts);
    const user = String(turn.user ?? '').trim();
    if (user) {
      const um = messages.appendMessage(db, {
        chatId,
        role: 'user',
        body: user,
        createdAt: ts,
        meta: { importedFrom: 'caveduck', chatlogId: turn.id ?? null, chatCount: turn.chatCount ?? null },
      });
      insertedIds.push(um.id);
    }
    const assistant = String(turn.assistant ?? '').trim();
    if (!assistant) continue;
    const patch = normalizeWidgetValues(turn.widgetValue ?? {});
    const am = messages.appendMessage(db, {
      chatId,
      role: 'assistant',
      body: assistant,
      raw: assistant,
      statePatch: Object.keys(patch).length ? patch : null,
      createdAt: ts + 1,
      meta: {
        importedFrom: 'caveduck',
        chatlogId: turn.id ?? null,
        chatCount: turn.chatCount ?? null,
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.imagePath ? { imagePath: turn.imagePath } : {}),
      },
    });
    insertedIds.push(am.id);
  }

  const state = normalizeWidgetValues(latest.state ?? {});
  const patch = {
    state,
    ...(latest.longTermMemory ? { summary: String(latest.longTermMemory) } : {}),
  };
  chats.updateChat(db, chatId, patch);

  // 压缩进度停在「最近 keepRecent 条」之前；一条都没插就不动
  if (insertedIds.length > keepRecent) {
    const through = insertedIds[insertedIds.length - keepRecent - 1];
    db.prepare('UPDATE chat SET compacted_through_id = ?, compacted_at = ? WHERE id = ?')
      .run(through, Date.now(), chatId);
  }

  // 旧的短记忆/场景快照各留一条，方便面板里看到「导入时是什么状态」
  if (latest.shortTermMemory) {
    memories.addMemory(db, {
      chatId, kind: 'key_moment', content: String(latest.shortTermMemory), pinned: true,
      meta: { importedFrom: 'caveduck', at: 'latest-short-term' },
    });
  }
  if (latest.longTermMemory) {
    memories.addMemory(db, {
      chatId, kind: 'summary', content: String(latest.longTermMemory),
      meta: { importedFrom: 'caveduck', at: 'latest-long-term' },
    });
  }

  return {
    chatId,
    messages: insertedIds.length,
    turns: list.length,
    firstAt: list.length ? (Date.parse(list[0].createdAt) || null) : null,
    lastAt: lastAt || null,
    summaryChars: [...String(latest.longTermMemory ?? '')].length,
    stateKeys: Object.keys(state),
  };
}
