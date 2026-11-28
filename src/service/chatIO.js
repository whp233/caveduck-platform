// 聊天记录导入 / 导出（JSONL）。
//
// 导出格式对齐 SillyTavern：每行一条消息，字段同时给 `mes`（ST 读这个）和 `body`（本平台读这个），
// 第一行是本平台的元信息头（ST 会忽略不认识的行）。这样导出的文件既能回灌本平台，
// 也能直接丢进酒馆。
//
// 导入兼容三种：
//   1. 本平台导出的 JSONL（有 _type 头）
//   2. SillyTavern JSONL（is_user / mes / send_date）
//   3. 纯文本转录（"用户: ..." / "角色: ..."），由调用方先用 derive 提卡，这里不做
import * as chats from '../store/chats.js';
import * as messages from '../store/messages.js';

export const HEADER_TYPE = 'caveduck-chat-header';

const iso = (ms) => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();

/** 导出成可读纯文本（.txt）。 */
export function exportChatTxt({ db, chatId, characterName = '', userName = '' } = {}) {
  const chat = chats.getChat(db, chatId);
  if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
  const rows = messages.listMessages(db, chatId, { limit: 100_000 });
  const charLabel = characterName || '角色';
  const userLabel = userName || '你';
  const lines = [
    `标题：${chat.title || '新会话'}`,
    `角色：${charLabel}`,
    `导出时间：${iso(Date.now())}`,
    ...(chat.summary ? ['', '── 前情摘要 ──', chat.summary] : []),
    '',
    '── 对话正文 ──',
    '',
  ];
  for (const r of rows) {
    const who = r.role === 'user' ? userLabel : r.role === 'system' ? '系统' : charLabel;
    lines.push(`[${iso(r.created_at)}] ${who}：`);
    lines.push(String(r.body ?? '').trim());
    lines.push('');
  }
  return lines.join('\n');
}

/** 导出成 JSONL 文本。 */
export function exportChatJsonl({ db, chatId, characterName = '', userName = '' } = {}) {
  const chat = chats.getChat(db, chatId);
  if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
  const rows = messages.listMessages(db, chatId, { limit: 100_000 });
  const lines = [JSON.stringify({
    _type: HEADER_TYPE,
    version: 1,
    chatId,
    title: chat.title,
    characterName,
    userName,
    state: chat.state ?? {},
    summary: chat.summary ?? '',
    exportedAt: iso(Date.now()),
  })];
  for (const r of rows) {
    lines.push(JSON.stringify({
      name: r.role === 'user' ? (userName || '你') : (characterName || '角色'),
      is_user: r.role === 'user',
      is_system: r.role === 'system',
      send_date: iso(r.created_at),
      mes: r.body ?? '',
      body: r.body ?? '',
      ...(r.raw ? { raw: r.raw } : {}),
      ...(r.state_patch && Object.keys(r.state_patch).length ? { statePatch: r.state_patch } : {}),
      ...(r.meta && Object.keys(r.meta).length ? { meta: r.meta } : {}),
    }));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 解析 JSONL。无法识别的行跳过并计数，不整体失败 —— 用户手改过的文件也能进。
 * @returns {{header:object|null, messages:Array<{role,body,raw,statePatch,meta,createdAt}>, skipped:number}}
 */
export function parseChatJsonl(text) {
  const out = { header: null, messages: [], skipped: 0 };
  const lines = String(text ?? '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { out.skipped++; continue; }
    if (obj && obj._type === HEADER_TYPE) { out.header = obj; continue; }
    const body = String(obj?.body ?? obj?.mes ?? '').trim();
    if (!body) { out.skipped++; continue; }
    const role = obj?.role === 'user' || obj?.role === 'assistant' || obj?.role === 'system'
      ? obj.role
      : obj?.is_user === true ? 'user'
        : obj?.is_system === true ? 'system'
          : 'assistant';
    const created = Date.parse(obj?.createdAt ?? obj?.send_date ?? '') || Date.now();
    out.messages.push({
      role,
      body,
      raw: typeof obj?.raw === 'string' ? obj.raw : null,
      statePatch: obj?.statePatch && typeof obj.statePatch === 'object' ? obj.statePatch : null,
      meta: obj?.meta && typeof obj.meta === 'object' ? obj.meta : {},
      createdAt: created,
    });
  }
  return out;
}

/** 把解析结果写进一个已存在的会话；返回写入条数与时间范围。 */
export function importChatJsonl({ db, chatId, text, replace = false } = {}) {
  const chat = chats.getChat(db, chatId);
  if (!chat) throw Object.assign(new Error('会话不存在'), { status: 404 });
  const parsed = parseChatJsonl(text);
  if (!parsed.messages.length) {
    throw Object.assign(new Error('没有可导入的消息（每行要是 JSON，且有 mes 或 body）'), { status: 400 });
  }
  if (replace) {
    const rows = messages.listMessages(db, chatId, { limit: 100_000 });
    for (const r of rows) messages.deleteMessage(db, r.id);
  }
  let count = 0;
  const base = Date.now();
  for (const [i, m] of parsed.messages.entries()) {
    // 没有时间戳的旧文件按顺序排，别全部挤在同一毫秒
    const createdAt = Number.isFinite(parsed.messages[i].createdAt) && parsed.messages[i].createdAt > 0
      ? parsed.messages[i].createdAt
      : base + i;
    messages.appendMessage(db, {
      chatId,
      role: m.role,
      body: m.body,
      raw: m.raw ?? undefined,
      statePatch: m.statePatch ?? undefined,
      createdAt,
      meta: { ...(m.meta ?? {}), importedFrom: 'jsonl' },
    });
    count++;
  }
  if (parsed.header?.summary && !chat.summary) {
    chats.updateChat(db, chatId, { summary: String(parsed.header.summary) });
  }
  if (parsed.header?.state && typeof parsed.header.state === 'object' && !Object.keys(chat.state ?? {}).length) {
    chats.updateChat(db, chatId, { state: parsed.header.state });
  }
  return {
    chatId,
    imported: count,
    skipped: parsed.skipped,
    header: parsed.header,
    firstAt: parsed.messages[0]?.createdAt ?? null,
    lastAt: parsed.messages[parsed.messages.length - 1]?.createdAt ?? null,
  };
}
