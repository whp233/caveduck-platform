// 前端：卡库（书架 + 角色页）+ 对话（SSE 流式）+ 卡编辑器 + 设置。原生 ES 模块，无构建。
//
// 路由（hash）：
//   #/                卡库书架
//   #/c/<id>          角色页（详情 / 会话列表 / 档案 / 导出）
//   #/chat/<id>       对话
//   #/edit/<id>       卡编辑器
//
// 对话的流式走 fetch + ReadableStream 自己解 SSE（EventSource 不支持 POST）。
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  items: [],
  q: '',
  openId: null,
  chatId: null,
  chat: null,
  streaming: false,
  controller: null,
  stickToBottom: true,
  heroCardId: null,      // 卡 → 对话的共享元素过渡用
  widgetOpen: undefined,
  greetingIndex: 0,
};

const stage = $('#stage');
const grid = $('#grid');
const emptyEl = $('#empty');
const toast = $('#toast');
const search = $('#search');
const fileInput = $('#file');
const messagesEl = $('#messages');
const inputEl = $('#input');

// ---------------------------------------------------------------- 小工具
let toastTimer = null;
function say(msg, isErr = false) {
  toast.textContent = msg;
  toast.className = `toast${isErr ? ' err' : ''}`;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, isErr ? 6000 : 2600);
}

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style') node.setAttribute('style', v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { error: text }; }
  if (!res.ok) {
    const err = new Error(body?.error || `HTTP ${res.status}`);
    err.body = body;
    err.status = res.status;
    throw err;
  }
  return body;
}

const fmtTime = (ts) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/** 状态栏渲染：模板是作者写的 HTML（本地可信），插入的变量值一律转义。 */
function renderWidgetHtml(widget, values = {}) {
  if (!widget?.template) return '';
  const labels = widget.labels ?? {};
  return widget.template.replace(/\{\{([A-Za-z_0-9]+)\}\}/g, (_full, key) => {
    if (key.startsWith('txt_')) {
      const label = labels[key] ?? widget.entryLabels?.[key];
      return label == null ? '' : escapeHtml(label);
    }
    const v = values[key];
    return v == null ? '' : escapeHtml(v);
  });
}

function paintWidget(values) {
  const panel = $('#widget-panel');
  const box = $('#widget');
  const widget = state.chat?.widget;
  if (!widget) { panel.hidden = true; return; }
  panel.hidden = false;
  const current = values ?? state.chat?.state ?? {};
  box.innerHTML = renderWidgetHtml(widget, current);

  // 摘要行：收起来时也能看到「现在几点 / 备忘录写了什么」，不用展开整块
  const bits = ['状态栏'];
  if (current.TIME) bits.push(String(current.TIME));
  if (current.DATE) bits.push(String(current.DATE));
  const memo = current.MEMO ?? current.MEMO_A;
  if (memo) bits.push(String(memo).slice(0, 14) + (String(memo).length > 14 ? '…' : ''));
  const label = $('#widget-summary');
  if (label) label.textContent = bits.join(' · ');

  if (state.widgetOpen === undefined) {
    try { state.widgetOpen = localStorage.getItem('caveduck-widget-open') === '1'; } catch { state.widgetOpen = false; }
  }
  panel.open = state.widgetOpen;
  panel.ontoggle = () => {
    state.widgetOpen = panel.open;
    try { localStorage.setItem('caveduck-widget-open', panel.open ? '1' : '0'); } catch { /* 隐私模式 */ }
  };
}

// ---------------------------------------------------------------- 视图切换
const views = {
  home: $('#view-home'),
  card: $('#view-card'),
  chat: $('#view-chat'),
  editor: $('#view-editor'),
};

function showView(name, title) {
  for (const [k, node] of Object.entries(views)) node.hidden = k !== name;
  document.body.dataset.view = name;
  closeRail();
  if (title) {
    document.title = title;
    const bar = $('#mobilebar-title');
    if (bar) bar.textContent = title;
  }
  if (name !== 'chat') stage.scrollTop = 0;
}

function openRail() {
  document.body.classList.add('rail-open');
  const scrim = $('#scrim');
  if (scrim) scrim.hidden = false;      // [hidden] 是 !important，必须真的摘掉
}

function closeRail() {
  document.body.classList.remove('rail-open');
  const scrim = $('#scrim');
  if (scrim) scrim.hidden = true;
}

/**
 * 视图切换包在 View Transition 里：列表 ↔ 对话是有方向的淡入淡出，
 * 卡片与头像之间还能变成「同一个元素长大」。关掉动效的用户直接切。
 *
 * 注意：传给它的回调必须是**同步的 DOM 切换**。Chrome 在回调前后各拍一次快照，
 * 回调里等接口会撞上 prepaint 检查（InvalidStateError: Prepaint layout check failed），
 * 数据加载一律放在过渡之外。
 */
function withViewTransition(update) {
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const run = () => {
    try { update(); } catch (err) { console.error(err); }
  };
  if (!state.hasRouted || !document.startViewTransition || reduce) { run(); return Promise.resolve(); }
  try {
    const t = document.startViewTransition(run);
    t.updateCallbackDone?.catch(() => {});
    t.ready?.catch(() => {});
    return t.finished.catch(() => {});
  } catch {
    run();
    return Promise.resolve();
  }
}

function clearHeroNames() {
  $$('.shelf-card .cover, .shelf-card > img, #card-portrait img').forEach((n) => { n.style.viewTransitionName = ''; });
  const avatar = $('#chat-avatar');
  if (avatar) avatar.style.viewTransitionName = '';
  state.heroCardId = null;
}

// ---------------------------------------------------------------- 左栏 + 书架
function railAvatar(it) {
  const initial = (it.name || '?').slice(0, 1);
  const box = el('span', { class: 'ava', 'aria-hidden': 'true' });
  if (it.avatarUrl) {
    const img = el('img', { src: it.avatarUrl, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => { img.remove(); box.textContent = initial; });
    box.append(img);
  } else {
    box.textContent = initial;
  }
  return box;
}

function renderRail() {
  const box = $('#rail-list');
  if (!state.items.length) {
    box.replaceChildren(el('p', {
      class: 'rail-empty',
      text: state.q ? '没有匹配的角色' : '还没有角色卡。左下角「导入角色卡」，或者把文件拖进窗口。',
    }));
    return;
  }
  const activeId = state.openId ?? state.chat?.characterId ?? null;
  box.replaceChildren(...state.items.map((it) => el('a', {
    class: 'rail-item',
    href: `#/c/${encodeURIComponent(it.id)}`,
    'aria-current': activeId === it.id ? 'true' : 'false',
  },
  railAvatar(it),
  el('span', { class: 'rail-meta' },
    el('span', { class: 'name', text: it.name }),
    el('span', { class: 'sub', text: subtitleFor(it) })))));
}

function subtitleFor(it) {
  const bits = [];
  if (it.tags?.length) bits.push(it.tags[0]);
  if (it.chatCount) bits.push(`${it.chatCount} 会话`);
  if (!bits.length) bits.push(`${it.summary?.chars ?? 0} 字`);
  return bits.join(' · ');
}

function renderShelf() {
  grid.replaceChildren();
  const query = state.q.trim();
  emptyEl.hidden = state.items.length > 0;

  $('#home-title').textContent = query ? `搜索「${query}」` : '全部角色';
  $('#home-sub').textContent = state.items.length
    ? `${state.items.length} 张卡 · 本地 SQLite，不上传`
    : (query ? '没有匹配的角色' : '');

  for (const it of state.items) {
    const s = it.summary ?? {};
    const initial = (it.name || '?').slice(0, 1);
    const fallback = el('div', { class: 'cover initials', text: initial });
    let media = fallback;
    if (it.avatarUrl) {
      media = el('img', { class: 'cover', src: it.avatarUrl, alt: '', loading: 'lazy' });
      media.addEventListener('error', () => media.replaceWith(fallback));
    }
    grid.append(el('article', { class: 'shelf-card', dataset: { cardId: it.id } },
      media,
      el('h3', {}, el('a', { class: 'card-link', href: `#/c/${encodeURIComponent(it.id)}`, text: it.name })),
      el('p', { text: s.excerpt || '（没有简介）' }),
      el('footer', {},
        el('span', { text: `${s.chars ?? 0} 字` }),
        el('span', { text: `${it.chatCount ?? 0} 会话` }))));
  }
}

async function loadList() {
  const qs = state.q ? `?q=${encodeURIComponent(state.q)}` : '';
  const data = await api(`/api/characters${qs}`);
  state.items = data.items ?? [];
  state.listLoaded = true;
  renderRail();
  renderShelf();
}

/** 深链直接进对话/编辑器时，左栏还没数据 —— 补一次，否则侧栏是空的。 */
async function ensureList() {
  if (!state.listLoaded) await loadList();
}

async function showHome() {
  state.openId = null;
  state.chatId = null;
  state.chat = null;
  showView('home', 'caveduck');
  await loadList();
  await renderRecent();
}

/** 「接着上次」：最近聊过的几个会话，点一下直接回去。空会话不算。 */
async function renderRecent() {
  const box = $('#recent');
  const list = $('#recent-list');
  const data = await api('/api/chats').catch(() => ({ items: [] }));
  const items = (data.items ?? [])
    .filter((c) => (c.messageCount ?? 0) > 0)
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt ?? 0) - (a.lastMessageAt ?? a.updatedAt ?? 0))
    .slice(0, 4);
  if (!items.length) { box.hidden = true; return; }
  box.hidden = false;
  const nameOf = (id) => state.items.find((i) => i.id === id)?.name ?? '角色';
  list.replaceChildren(...items.map((c) => el('button', {
    class: 'recent-card',
    type: 'button',
    onclick: () => { location.hash = `#/chat/${encodeURIComponent(c.id)}`; },
  },
  el('span', { class: 'recent-name', text: nameOf(c.characterId) }),
  el('span', { class: 'recent-title', text: c.title || '未命名会话' }),
  el('span', { class: 'recent-meta', text: `${c.messageCount} 条${c.lastMessageAt ? ` · ${fmtDay(c.lastMessageAt)}` : ''}` }))));
}

// ---------------------------------------------------------------- 角色页
async function openCard(id) {
  state.openId = id;
  state.chatId = null;
  state.chat = null;
  renderRail();
  try {
    const [d, chatList, editorPayload] = await Promise.all([
      api(`/api/characters/${encodeURIComponent(id)}`),
      api(`/api/chats?characterId=${encodeURIComponent(id)}`),
      api(`/api/characters/${encodeURIComponent(id)}/editor`),
    ]);
    renderCard(d, chatList.items ?? [], editorPayload);
    showView('card', d.name);
  } catch (err) {
    say(err.message, true);
    location.hash = '#/';
  }
}

function renderCard(d, sessions, editorPayload) {
  const s = d.summary ?? {};

  // 立绘
  const portrait = $('#card-portrait');
  portrait.replaceChildren();
  if (d.avatarUrl) {
    const img = el('img', { src: d.avatarUrl, alt: '' });
    img.addEventListener('error', () => { portrait.textContent = (d.name || '?').slice(0, 1); });
    portrait.append(img);
  } else {
    portrait.textContent = (d.name || '?').slice(0, 1);
  }

  $('#card-eyebrow').textContent = s.spec ? `角色卡 · ${s.spec}${d.worldId ? ' · 已绑世界' : ''}` : '角色卡';
  $('#card-name').textContent = d.name;
  $('#card-tags').replaceChildren(
    ...[...(s.tags ?? []), ...(s.creator ? [`by ${s.creator}`] : [])]
      .slice(0, 8).map((t) => el('span', { class: 'chip', text: t })),
  );
  $('#card-excerpt').textContent = s.excerpt || '（这张卡没有写 description）';

  // 多开场白选择（主开场白 + 备选开场白）
  const greetingsBox = $('#card-greetings');
  const firstMes = String(d.card?.data?.first_mes ?? '').trim();
  const alts = Array.isArray(d.card?.data?.alternate_greetings) ? d.card.data.alternate_greetings : [];
  const greetingItems = [
    ...(firstMes ? [{ index: 0, label: '主开场白', text: firstMes }] : []),
    ...alts.map((t, i) => ({ index: i + 1, label: `备选 ${i + 1}`, text: String(t ?? '').trim() })).filter((g) => g.text),
  ];
  state.greetingIndex = greetingItems.length ? greetingItems[0].index : null;
  if (greetingItems.length) {
    greetingsBox.hidden = false;
    const previewEl = el('div', { class: 'greeting-preview', text: greetingItems[0].text });
    const chipsRow = el('div', { class: 'chips wrap' });
    const renderChips = () => {
      chipsRow.replaceChildren(
        el('span', { class: 'dim tiny', text: '开场白：' }),
        ...greetingItems.map((g) => el('button', {
          type: 'button',
          class: 'chip',
          'aria-pressed': state.greetingIndex === g.index ? 'true' : 'false',
          text: g.label,
          onclick: () => {
            state.greetingIndex = g.index;
            previewEl.textContent = g.text;
            renderChips();
          },
        })),
      );
    };
    renderChips();
    greetingsBox.replaceChildren(chipsRow, previewEl);
  } else {
    greetingsBox.hidden = true;
    greetingsBox.replaceChildren();
  }

  const exportLink = (fmt, label) => el('a', {
    class: 'btn small', href: `/api/characters/${encodeURIComponent(d.id)}/export?format=${fmt}`, download: '', text: label,
  });
  $('#card-actions').replaceChildren(
    el('button', {
      class: 'btn primary', type: 'button', text: '开始对话', onclick: () => startChat(d.id, state.greetingIndex),
    }),
    el('button', {
      class: 'btn', type: 'button', text: '编辑角色卡', onclick: () => { location.hash = `#/edit/${encodeURIComponent(d.id)}`; },
    }),
    el('span', { class: 'spacer' }),
    exportLink('png', 'PNG'),
    exportLink('charx', 'CHARX'),
    exportLink('json', 'JSON'),
    el('button', {
      class: 'btn small ghost', type: 'button', text: '复制', onclick: () => duplicate(d.id),
    }),
    el('button', {
      class: 'btn small danger', type: 'button', text: '删除', onclick: () => removeCard(d.id, d.name),
    }),
  );

  // 校验提示
  const notices = $('#card-notices');
  notices.replaceChildren();
  if (d.check?.errors?.length) {
    notices.append(el('div', { class: 'notice', text: `校验错误：\n${d.check.errors.join('\n')}` }));
  }
  if (d.check?.warnings?.length) {
    notices.append(el('div', { class: 'notice warn', text: `校验提示：\n${d.check.warnings.map((w) => `· ${w}`).join('\n')}` }));
  }

  // 会话
  $('#card-sessions').replaceChildren(...(sessions.length
    ? sessions.map((c) => el('button', {
      class: 'session',
      type: 'button',
      onclick: () => { location.hash = `#/chat/${encodeURIComponent(c.id)}`; },
    },
    el('span', { class: 't', text: c.title || '未命名会话' }),
    el('span', { class: 'n', text: `${c.messageCount ?? 0} 条${c.lastMessageAt ? ` · ${fmtDay(c.lastMessageAt)}` : ''}` })))
    : [el('p', { class: 'dim small', text: '还没有会话，点「开新会话」写第一句。' })]));

  $('#card-new-chat').onclick = () => startChat(d.id);

  // 档案：只列已填的 12 段，全是空的就一句话说清楚（一屏「未填」不好看也没信息）
  $('#card-stats').textContent = `${s.chars ?? 0} 字 · ${(s.greetingCount ?? 0) + 1} 开场白 · ${s.bookEntries ?? 0} 世界书`;
  const stats = editorPayload?.stats ?? [];
  const filled = stats.filter((st) => st.filled);
  const rows = filled.map((st) => el('div', { style: 'display:contents' },
    el('dt', { text: st.label }),
    el('dd', { text: `${st.chars} 字` })));
  if (!stats.length) {
    rows.push(el('dt', { class: 'none', text: '这张卡没有 12 段结构（老卡只填了大口袋字段）。' }));
  } else if (!filled.length) {
    rows.push(el('dt', { class: 'none', text: '12 段还空着 —— 点「编辑角色卡」填，填了才会进提示词。' }));
  } else if (filled.length < stats.length) {
    rows.push(el('dt', { class: 'none', text: `还有 ${stats.length - filled.length} 段未填` }));
  }
  $('#card-sections').replaceChildren(...rows);
}

function fmtDay(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? fmtTime(ts) : `${d.getMonth() + 1}/${d.getDate()}`;
}

async function duplicate(id) {
  try {
    await api(`/api/characters/${encodeURIComponent(id)}/duplicate`, { method: 'POST' });
    await loadList();
    say('已复制');
  } catch (err) { say(err.message, true); }
}

async function removeCard(id, name) {
  if (!confirm(`删除「${name}」？它的会话和消息会一起删掉。`)) return;
  try {
    await api(`/api/characters/${encodeURIComponent(id)}`, { method: 'DELETE' });
    say('已删除');
    location.hash = '#/';
  } catch (err) { say(err.message, true); }
}

async function startChat(characterId, greetingIndex = null) {
  try {
    const body = { characterId };
    if (greetingIndex !== null && greetingIndex !== undefined) body.greetingIndex = greetingIndex;
    const chat = await api('/api/chats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    // 让角色页立绘和对话页头像共享一个 view-transition-name：点进去时是「同一张图长大」
    state.heroCardId = characterId;
    const thumb = $('#card-portrait img');
    if (thumb) thumb.style.viewTransitionName = 'hero';
    location.hash = `#/chat/${encodeURIComponent(chat.id)}`;
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 导入
async function importFiles(files) {
  const list = [...files];
  if (!list.length) return;
  for (const f of list) {
    try {
      say(`导入 ${f.name} …`);
      const out = await api(`/api/characters/import?filename=${encodeURIComponent(f.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: f,
      });
      say(`导入成功：${out.character.name}${out.warnings?.length ? `（${out.warnings.length} 条提示）` : ''}`);
    } catch (err) {
      const issues = err.body?.issues?.length ? `：${err.body.issues.join('；')}` : '';
      say(`${f.name} 失败 —— ${err.message}${issues}`, true);
    }
  }
  await loadList();
}

// ---------------------------------------------------------------- 对话
async function showChat(chatId) {
  state.chatId = chatId;
  state.openId = null;
  showView('chat', '对话');
  messagesEl.replaceChildren(el('p', { class: 'dim', text: '载入中…' }));
  try {
    const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
    state.chat = chat;
    state.openId = chat.characterId ?? null;
    renderRail();
    showView('chat', chat.characterName || '对话');
    $('#chat-character').textContent = chat.characterName;
    paintAvatar(chat);
    renderMessages(chat.messages ?? []);
    paintWidget(chat.state);
    updateMeta(chat);
    syncSendState();
    if (!window.matchMedia('(max-width: 900px)').matches) inputEl.focus();
  } catch (err) {
    messagesEl.replaceChildren(el('p', { class: 'notice', text: err.message }));
  }
}

/** 对话页头像：有立绘用立绘，没有就用名字首字；参与角色页 → 对话的共享元素过渡。 */
function paintAvatar(chat) {
  const box = $('#chat-avatar');
  if (!box) return;
  box.replaceChildren();
  if (chat?.avatarUrl) {
    box.append(el('img', { src: chat.avatarUrl, alt: '' }));
  } else {
    box.textContent = (chat?.characterName || '?').slice(0, 1);
  }
  if (state.heroCardId && state.heroCardId === chat?.characterId) box.style.viewTransitionName = 'hero';
}

function updateMeta(chat) {
  const bits = [];
  if (chat?.messages?.length) bits.push(`${chat.messages.length} 条消息`);
  if (chat?.memory?.summaryChars) bits.push(`摘要 ${chat.memory.summaryChars} 字`);
  bits.push(chat?.title ?? '新会话');
  $('#chat-meta').textContent = bits.join(' · ');
}

function bubble(m, { last = false } = {}) {
  const role = m.role === 'user' ? 'user' : 'assistant';
  // 模型爱在结尾堆空行；只在显示时去掉，落库的原文不动
  const body = String(m.body || m.raw || '').replace(/\s+$/, '');
  const node = el('div', { class: `msg ${role}`, dataset: { id: m.id ?? '' } },
    el('div', { class: 'who', text: role === 'assistant' ? (state.chat?.characterName ?? '角色') : '你' }),
    el('div', { class: 'bubble', text: body || '（空）' }));

  if (m.id) {
    const actions = [];
    const variants = Array.isArray(m.meta?.variants) ? m.meta.variants : [];
    const vIdx = Number.isInteger(m.meta?.variantIndex) ? m.meta.variantIndex : Math.max(0, variants.length - 1);
    if (variants.length > 1) node.dataset.hasVariants = '1';

    if (role === 'assistant') {
      if (variants.length > 1) {
        actions.push(el('span', { class: 'variant-pager' },
          el('button', {
            class: 'link-btn',
            type: 'button',
            text: '◀',
            'aria-label': '上一分支',
            onclick: () => selectVariant(m.id, (vIdx - 1 + variants.length) % variants.length),
          }),
          el('span', { text: `${vIdx + 1}/${variants.length}` }),
          el('button', {
            class: 'link-btn',
            type: 'button',
            text: '▶',
            'aria-label': '下一分支',
            onclick: () => selectVariant(m.id, (vIdx + 1) % variants.length),
          })));
      }
      if (last && (state.chat?.messages ?? []).some((x) => x.role === 'user')) {
        actions.push(el('button', { class: 'link-btn', type: 'button', text: '新分支', onclick: () => branchReply(m.id) }));
      }
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '重生成', onclick: () => regenerate(m.id) }));
      if (last) actions.push(el('button', { class: 'link-btn', type: 'button', text: '续写', onclick: () => continueReply() }));
    } else {
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '编辑', onclick: () => startEdit(node, m) }));
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '从这重来', onclick: () => regenerate(m.id, { fromUser: true }) }));
    }
    actions.push(el('button', { class: 'link-btn', type: 'button', text: '复制', onclick: () => copyText(body) }));
    // 悬浮操作放在气泡外侧的空白里：绝对定位，不占高度，鼠标经过才出现
    node.append(el('div', { class: 'msg-foot' },
      el('span', { class: 'stamp', text: m.createdAt ? fmtTime(m.createdAt) : '' }),
      ...actions));
  }
  return node;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    say('已复制');
  } catch { say('复制失败', true); }
}

function renderMessages(list) {
  messagesEl.replaceChildren();
  if (!list.length) {
    messagesEl.append(el('div', { class: 'chat-hint' },
      el('p', { class: 'big', text: '这是新会话。' }),
      el('p', { text: '开场白、场景和角色设定已经在提示词里了。直接说第一句话就行；还没配模型的话，点右上角「模型」。' })));
  }
  list.forEach((m, i) => messagesEl.append(bubble(m, { last: i === list.length - 1 && m.role === 'assistant' })));
  scrollToBottom(true);
}

function scrollToBottom(force = false) {
  if (!force && !state.stickToBottom) return;
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

messagesEl.addEventListener('scroll', () => {
  const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  state.stickToBottom = gap < 80;
});

function setStreaming(on) {
  state.streaming = on;
  $('#send').hidden = on;
  $('#stop').hidden = !on;
  inputEl.disabled = false;
  syncSendState();
}

/** 输入为空 / 正在生成时就别让「发送」显得可点。 */
function syncSendState() {
  const btn = $('#send');
  if (!btn) return;
  btn.disabled = state.streaming || inputEl.value.trim() === '';
}

/** 解 SSE：把响应体按事件切开，逐个回调。path 可以是任意会返回 SSE 的接口。 */
async function streamRequest(path, body, onEvent) {
  const controller = new AbortController();
  state.controller = controller;
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: controller.signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    let msg = `HTTP ${res.status}`;
    try { msg = JSON.parse(text).error || msg; } catch { /* 原样 */ }
    throw new Error(msg);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const dispatch = (raw) => {
    let type = 'message';
    let data = '';
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!data) return;
    try { onEvent(type, JSON.parse(data)); } catch { /* 坏事件忽略 */ }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      dispatch(buf.slice(0, idx));
      buf = buf.slice(idx + 2);
    }
  }
  if (buf.trim()) dispatch(buf);
}

function streamSend(chatId, content, onEvent) {
  return streamRequest(`/api/chats/${encodeURIComponent(chatId)}/messages`, { content }, onEvent);
}

/** 挂一个「正在生成」的助手气泡（可带思考块）。返回 { node, bubble }。 */
function mountAssistantTurn() {
  const bubble = el('div', { class: 'bubble', text: '' });
  const node = el('div', { class: 'msg assistant streaming' },
    el('div', { class: 'who', text: state.chat?.characterName ?? '角色' }),
    bubble);
  messagesEl.append(node);
  return { node, bubble };
}

/**
 * 推理模型的思考增量。看不见的等待最难受：deepseek-flash / reasoner 这类模型
 * 正文开始前可能先想好几秒，把 reasoning 摊开显示，界面才不会像卡死。
 */
function appendReasoning(turn, text) {
  let box = turn.node.querySelector('.thinking');
  if (!box) {
    const pre = el('pre');
    box = el('details', { class: 'thinking', open: '' }, el('summary', { text: '思考中…' }), pre);
    box._pre = pre;
    turn.node.insertBefore(box, turn.bubble);
  }
  box._pre.textContent += text;
  box.querySelector('summary').textContent = `思考过程 · ${box._pre.textContent.length} 字`;
}

/** 重生成 / 从某条用户消息重来。fromUser 时先用仅用户消息的位置当锚点。 */
async function regenerate(messageId, { fromUser = false } = {}) {
  if (state.streaming || !state.chatId) return;
  setStreaming(true);
  let failed = null;
  let turn = null;
  let text = '';

  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/regenerate`, { messageId }, (type, ev) => {
      if (type === 'rolled-back') {
        $$('.msg[data-id]', messagesEl).forEach((n) => {
          if (Number(n.dataset.id) >= ev.removedFrom) n.remove();
        });
      } else if (type === 'reasoning') {
        if (!turn) turn = mountAssistantTurn();
        appendReasoning(turn, ev.text);
        scrollToBottom();
      } else if (type === 'delta') {
        if (!turn) turn = mountAssistantTurn();
        text += ev.text;
        turn.bubble.textContent = text;
        scrollToBottom();
      } else if (type === 'error') {
        failed = ev.message;
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    setStreaming(false);
    if (failed) messagesEl.append(el('div', { class: 'notice', text: `出错了：${failed}` }));
    await refreshChat();
  }
}

/** 平行分支：保留原回答并生成新变体。 */
async function branchReply(messageId) {
  if (state.streaming || !state.chatId) return;
  const target = $(`.msg.assistant[data-id="${messageId}"]`, messagesEl) ?? $$('.msg.assistant', messagesEl).at(-1);
  const targetBubble = target?.querySelector('.bubble');
  setStreaming(true);
  let failed = null;
  let text = '';
  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${messageId}/variant`, {}, (type, ev) => {
      if (type === 'prompt') renderPromptReport(ev.report);
      else if (type === 'delta') {
        text += ev.text;
        if (targetBubble) targetBubble.textContent = text;
        target?.classList.add('streaming');
        scrollToBottom();
      } else if (type === 'error') failed = ev.message;
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    target?.classList.remove('streaming');
    setStreaming(false);
    if (failed) say(failed, true);
    await refreshChat();
  }
}

async function selectVariant(messageId, index) {
  if (state.streaming || !state.chatId) return;
  try {
    await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${messageId}/variant`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ index }),
    });
    await refreshChat();
  } catch (err) { say(err.message, true); }
}

/** 续写：把增量接在最后一条助手气泡后面。 */
async function continueReply() {
  if (state.streaming || !state.chatId) return;
  const nodes = $$('.msg.assistant', messagesEl);
  const target = nodes.at(-1);
  const targetBubble = target?.querySelector('.bubble');
  const baseText = targetBubble?.textContent ?? '';
  setStreaming(true);
  let failed = null;
  let text = '';

  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/continue`, {}, (type, ev) => {
      if (type === 'delta') {
        text += ev.text;
        if (targetBubble) targetBubble.textContent = baseText + text;
        target?.classList.add('streaming');
        scrollToBottom();
      } else if (type === 'error') {
        failed = ev.message;
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    target?.classList.remove('streaming');
    setStreaming(false);
    if (failed) messagesEl.append(el('div', { class: 'notice', text: `出错了：${failed}` }));
    await refreshChat();
  }
}

/** 原地编辑一条消息，保存后可选择从这里重生成。 */
function startEdit(node, message) {
  const bubbleEl = node.querySelector('.bubble');
  if (!bubbleEl || node.querySelector('.bubble-edit')) return;
  const area = el('textarea', { class: 'bubble-edit', rows: '3' });
  area.value = message.body ?? '';
  const actions = el('div', { class: 'edit-actions' },
    el('button', {
      class: 'btn small primary',
      type: 'button',
      text: '保存',
      onclick: async () => {
        const body = area.value.trim();
        if (!body) { say('正文不能为空', true); return; }
        try {
          await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${message.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ body }),
          });
          await refreshChat();
          say('已保存');
          if (message.role === 'user' && confirm('要从这条重新生成后面的回复吗？')) {
            await regenerate(message.id, { fromUser: true });
          }
        } catch (err) { say(err.message, true); }
      },
    }),
    el('button', { class: 'btn small', type: 'button', text: '取消', onclick: () => refreshChat() }));

  bubbleEl.replaceWith(el('div', { class: 'bubble editing' }, area, actions));
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

/** 从服务端重新拉一次会话，DOM 以服务端为准重建（动作类操作后统一走这里）。 */
async function refreshChat() {
  if (!state.chatId) return null;
  const fresh = await api(`/api/chats/${encodeURIComponent(state.chatId)}`).catch(() => null);
  if (!fresh) return null;
  state.chat = fresh;
  renderMessages(fresh.messages ?? []);
  paintWidget(fresh.state);
  updateMeta(fresh);
  return fresh;
}

async function send() {
  const content = inputEl.value.trim();
  if (!content || state.streaming || !state.chatId) return;
  inputEl.value = '';
  syncSendState();
  setStreaming(true);
  $$('.chat-hint', messagesEl).forEach((n) => n.remove());

  const placeholder = el('div', { class: 'msg user' },
    el('div', { class: 'who', text: '你' }),
    el('div', { class: 'bubble', text: content }));
  const waiting = el('div', { class: 'chat-hint', id: 'thinking' }, el('p', { class: 'dim', text: '…' }));
  messagesEl.append(placeholder, waiting);
  scrollToBottom(true);

  let turn = null;
  let text = '';
  let failed = null;

  try {
    await streamSend(state.chatId, content, (type, ev) => {
      if (type === 'user' && ev.message) {
        placeholder.dataset.id = ev.message.id;
        placeholder.append(el('div', { class: 'stamp', text: fmtTime(ev.message.createdAt) }));
      } else if (type === 'prompt') {
        renderPromptReport(ev.report);
        $('#thinking')?.remove();
      } else if (type === 'reasoning') {
        if (!turn) { $('#thinking')?.remove(); turn = mountAssistantTurn(); }
        appendReasoning(turn, ev.text);
        scrollToBottom();
      } else if (type === 'delta') {
        if (!turn) { $('#thinking')?.remove(); turn = mountAssistantTurn(); }
        text += ev.text;
        turn.bubble.textContent = text;
        scrollToBottom();
      } else if (type === 'error') {
        failed = ev.message;
      } else if (type === 'state') {
        paintWidget(ev.state);
        if (ev.dropped?.length) console.warn('状态字段被丢弃：', ev.dropped);
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    $('#thinking')?.remove();
    setStreaming(false);
    if (failed) messagesEl.append(el('div', { class: 'notice', text: `出错了：${failed}` }));
    await refreshChat();
    scrollToBottom();
  }
}

/** 预算条 + 明细：把「哪一段吃了多少 token」画成一条比例尺，比一堆数字直观。 */
function renderPromptReport(report) {
  if (!report) return;
  const pill = $('#prompt-pill');
  if (pill) {
    pill.hidden = false;
    pill.textContent = `${report.used} / ${report.budget} tok`;
  }

  const bar = $('#prompt-bar');
  if (bar) {
    const segments = (report.segments ?? []).filter((s) => s.tokens > 0);
    const total = Math.max(1, segments.reduce((a, s) => a + s.tokens, 0));
    bar.replaceChildren(...segments.map((s) => el('span', {
      dataset: { kept: s.kept ? '1' : '0' },
      style: `flex:${(s.tokens / total).toFixed(4)} 0 0`,
      title: `${s.key} · ${s.tokens} tok · ${s.reason ?? ''}`,
    })));
  }

  const lines = [
    `预算 ${report.budget} tok · 估算 ${report.used} · 剩余 ${report.remaining}`,
    `历史 ${report.historyKept}/${report.historyTotal} 条`,
    '',
    ...(report.segments ?? []).map((s) => `${s.kept ? '✔' : '✘'} ${String(s.key).padEnd(14)} ${String(s.tokens).padStart(6)} tok  ${s.reason ?? ''}`),
  ];
  if (report.dropped?.length) lines.push('', `因预算被丢：${report.dropped.join(', ')}`);
  $('#prompt-report').textContent = lines.join('\n');
}

/** 提示词全文检查器：把这一段真正发出去的内容摊开看（含被丢段的原文）。 */
async function openPromptInspector() {
  if (!state.chatId) return;
  const lastUser = [...(state.chat?.messages ?? [])].reverse().find((m) => m.role === 'user');
  const dialog = $('#prompt-dialog');
  $('#prompt-full').textContent = '组装中…';
  $('#prompt-meta').textContent = '';
  dialog.showModal();
  try {
    const j = await api(`/api/chats/${encodeURIComponent(state.chatId)}/prompt?text=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: lastUser?.body ?? inputEl.value ?? '' }),
    });
    const loreText = (j.lorebookHits ?? []).length
      ? `命中世界书 ${j.lorebookHits.length} 条：${j.lorebookHits.map((h) => `${h.name}(${(h.matchedKeys ?? []).join(',')})`).join('；')}`
      : '命中世界书：0 条';
    const knobText = j.knobs
      ? `偏好旋钮：正反馈=${j.knobs.positiveBiasLevel} · 防代演=${j.knobs.userImpersonationLevel} · 接力=${j.knobs.contextRelayMode}`
      : '';
    const lines = [
      `模型：${j.model}（${j.provider}）· 估算 ${j.report.used}/${j.report.budget} tok`,
      knobText,
      loreText,
      '',
      '── 分段 ──',
      ...(j.segments ?? []).map((s) => `${s.kept ? '✔' : '✘'} ${s.key}  ${s.tokens} tok\n${s.text ? s.text : '（空）'}\n`),
      '── 最终 messages ──',
      ...j.messages.map((m, i) => `[${i}] ${m.role}（${m.content.length} 字）\n${m.content}`),
    ].filter((x) => x !== '');
    $('#prompt-meta').textContent = `预算 ${j.report.budget} · 估算 ${j.report.used} · 历史 ${j.report.historyKept}/${j.report.historyTotal} · ${loreText}`;
    $('#prompt-full').textContent = lines.join('\n\n');
  } catch (err) {
    $('#prompt-full').textContent = `组装失败：${err.message}`;
  }
}

// ---------------------------------------------------------------- 记忆
const MEMORY_KIND_LABEL = {
  locked_note: '锁定笔记',
  key_moment: '关键节点',
  fact: '事实',
  character_state: '角色状态',
  summary: '摘要归档',
};

async function openMemory() {
  if (!state.chatId) return;
  const dlg = $('#memory-dialog');
  if (!dlg.open) dlg.showModal();
  await refreshMemory();
}

async function refreshMemory() {
  if (!state.chatId) return;
  try {
    const panel = await api(`/api/chats/${encodeURIComponent(state.chatId)}/memories`);
    renderMemory(panel);
  } catch (err) { say(err.message, true); }
}

function renderMemory(panel) {
  $('#memory-stats').textContent = panel.enabled === false
    ? `自动压缩已关闭 · 未压缩 ${panel.uncompacted} 条 · 摘要 ${panel.summaryChars} 字`
    : `未压缩 ${panel.uncompacted}/${panel.threshold} 条 · 保留最近 ${panel.keepRecent} 条原文 · `
      + `摘要 ${panel.summaryChars} 字 · 归档 ${panel.counts?.summary ?? 0} 次`;
  $('#memory-summary').textContent = panel.summary
    || '（还没有摘要。攒够条数会自动压缩，也可以点「立即压缩」。）';

  const box = $('#memory-list');
  const items = (panel.items ?? []).filter((i) => i.kind !== 'summary');
  if (!items.length) {
    box.replaceChildren(el('div', { class: 'mem-empty', text: '还没有手动记忆条目。' }));
    return;
  }

  const order = Object.keys(MEMORY_KIND_LABEL);
  items.sort((a, b) => Number(b.pinned) - Number(a.pinned)
    || order.indexOf(a.kind) - order.indexOf(b.kind)
    || a.id - b.id);

  box.replaceChildren(...items.map((it) => el('div', { class: `mem-item${it.pinned ? ' pinned' : ''}` },
    el('span', { class: 'mem-kind', text: MEMORY_KIND_LABEL[it.kind] ?? it.kind }),
    el('span', { class: 'mem-text', text: it.content, title: it.content }),
    el('button', {
      class: 'btn tiny', type: 'button', text: it.pinned ? '取消钉' : '钉住', onclick: () => toggleMemory(it),
    }),
    el('button', {
      class: 'btn tiny danger-ghost', type: 'button', text: '删除', onclick: () => removeMemory(it),
    }))));
}

async function compactMemory() {
  const btn = $('#memory-compact');
  btn.disabled = true;
  btn.textContent = '压缩中…';
  try {
    const res = await api(`/api/chats/${encodeURIComponent(state.chatId)}/compact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    if (res.ok && res.skipped) say('没有可压缩的内容');
    else if (res.ok) say(`已压缩 ${res.compressed} 条，摘要 ${res.summaryChars} 字`);
    else say(res.reason || '压缩失败', true);

    await refreshMemory();
    const fresh = await api(`/api/chats/${encodeURIComponent(state.chatId)}`).catch(() => null);
    if (fresh) { state.chat = fresh; updateMeta(fresh); paintWidget(fresh.state); }
  } catch (err) {
    say(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '立即压缩';
  }
}

async function addMemoryItem() {
  const kind = $('#memory-kind').value;
  const content = $('#memory-content').value.trim();
  if (!content) { say('先写点内容', true); return; }
  try {
    await api(`/api/chats/${encodeURIComponent(state.chatId)}/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, content, pinned: $('#memory-pinned').checked }),
    });
    $('#memory-content').value = '';
    $('#memory-pinned').checked = false;
    await refreshMemory();
  } catch (err) { say(err.message, true); }
}

async function toggleMemory(item) {
  try {
    await api(`/api/memories/${item.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: !item.pinned }),
    });
    await refreshMemory();
  } catch (err) { say(err.message, true); }
}

async function removeMemory(item) {
  try {
    await api(`/api/memories/${item.id}`, { method: 'DELETE' });
    await refreshMemory();
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 卡编辑器
const editor = {
  id: null, payload: null, active: 'basic', dirty: false, draft: null,
};

function markDirty() {
  editor.dirty = true;
  const tag = $('#editor-dirty');
  if (tag) tag.hidden = false;
  const save = $('#editor-save');
  if (save) save.disabled = false;
}

async function openEditor(cardId) {
  const payload = await api(`/api/characters/${encodeURIComponent(cardId)}/editor`);
  editor.id = cardId;
  editor.payload = payload;
  editor.active = 'basic';
  editor.dirty = false;
  editor.draft = {
    name: payload.name ?? '',
    worldId: payload.worldId ?? null,
    sections: structuredClone(payload.sections),
    fields: { ...payload.fields },
    alternateGreetings: [...(payload.alternateGreetings ?? [])],
    book: {
      name: payload.book?.name ?? '',
      entries: structuredClone(payload.book?.entries ?? []),
    },
    widget: {
      template: payload.widget?.template ?? '',
      stateVars: [...(payload.widget?.state_vars ?? [])],
      labels: { ...(payload.widget?.labels ?? {}) },
      varDoc: { ...(payload.widget?.var_doc ?? {}) },
    },
  };
  state.openId = cardId;
  renderRail();
  showView('editor', `编辑 · ${payload.name}`);
  $('#editor-title').textContent = payload.name || '未命名';
  renderEditor();
}

function editorNavItems() {
  const items = [{ key: 'fields', label: '基础与预设', hint: '大口袋' }];
  for (const def of editor.payload.defs) items.push({ key: def.key, label: def.label });
  items.push({ key: 'greetings', label: '开场白', hint: '多开场' });
  items.push({ key: 'book', label: '世界书', hint: 'lorebook' });
  items.push({ key: 'widget', label: '状态栏', hint: 'widget' });
  return items;
}

function renderEditor() {
  const nav = $('#editor-nav');
  nav.replaceChildren(...editorNavItems().map((item) => el('button', {
    type: 'button',
    'aria-current': item.key === editor.active ? 'true' : 'false',
    onclick: () => { editor.active = item.key; renderEditor(); },
  },
  el('span', { text: item.label }),
  el('span', { class: 'count', text: editorCount(item.key) }))));

  const pane = $('#editor-pane');
  pane.replaceChildren();
  if (editor.active === 'fields') renderFieldsPane(pane);
  else if (editor.active === 'greetings') renderGreetingsPane(pane);
  else if (editor.active === 'book') renderBookPane(pane);
  else if (editor.active === 'widget') renderWidgetPane(pane);
  else renderSectionPane(pane, editor.active);

  $('#editor-dirty').hidden = !editor.dirty;
  $('#editor-save').disabled = !editor.dirty;
  $('#editor-sub').textContent = `${editor.payload.stats.filter((s) => s.filled).length}/12 段已填 · ${editor.draft.book.entries.length} 条世界书`;
}

function editorCount(key) {
  if (key === 'fields') {
    const n = Object.values(editor.draft.fields).join('').length;
    return n ? `${n}字` : '';
  }
  if (key === 'greetings') {
    const n = (editor.draft.fields.first_mes?.trim() ? 1 : 0) + editor.draft.alternateGreetings.length;
    return n ? `${n}条` : '';
  }
  if (key === 'book') {
    const n = editor.draft.book.entries.length;
    return n ? `${n}条` : '';
  }
  if (key === 'widget') return editor.draft.widget.template ? '已启用' : '未启用';
  const stat = editor.payload.stats.find((s) => s.key === key);
  return stat?.filled ? `${stat.chars}字` : '';
}

function textField(labelText, value, rows, onInput) {
  const ta = el('textarea', { rows: String(rows ?? 4), class: 'mono' });
  ta.value = value ?? '';
  ta.addEventListener('input', () => onInput(ta.value));
  return el('label', { class: 'field' }, el('span', { text: labelText }), ta);
}

/** 短字段（年龄/性别/身高）只给一行，别让三个空盒子占满屏幕。 */
const SHORT_FIELDS = new Set(['age', 'gender', 'height']);

function renderSectionPane(pane, key) {
  const def = editor.payload.defs.find((d) => d.key === key);
  if (!def) return;
  pane.append(
    el('h3', { text: def.label }),
    el('p', { class: 'hint', text: '这些段落会按顺序进「角色」段；留空即不出现。' }),
    ...def.fields.map((f) => textField(
      f.hint ? `${f.label} · ${f.hint}` : f.label,
      editor.draft.sections[key]?.[f.key],
      f.rows ?? (SHORT_FIELDS.has(f.key) ? 1 : 4),
      (v) => { editor.draft.sections[key][f.key] = v; markDirty(); },
    )),
  );
}

function renderFieldsPane(pane) {
  const nameInput = el('input', { type: 'text', value: editor.draft.name ?? '' });
  nameInput.addEventListener('input', () => { editor.draft.name = nameInput.value; markDirty(); });

  const worldSel = el('select', {});
  worldSel.append(el('option', { value: '', text: '（不挂接共享世界观）' }));
  for (const w of editor.payload.worlds ?? []) {
    const opt = el('option', { value: w.id, text: `${w.name || '未命名世界'}${w.loreCount ? ` (${w.loreCount}条)` : ''}` });
    if (w.id === editor.draft.worldId) opt.selected = true;
    worldSel.append(opt);
  }
  worldSel.addEventListener('change', async () => {
    try {
      await api(`/api/characters/${encodeURIComponent(editor.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ worldId: worldSel.value || null }),
      });
      editor.draft.worldId = worldSel.value || null;
      say(worldSel.value ? '已关联世界观' : '已取消世界观关联');
    } catch (err) { say(err.message, true); }
  });

  const presetChips = (editor.payload.presets ?? []).map((p) => el('button', {
    type: 'button',
    class: 'chip',
    text: `套用 ${p.name}`,
    title: p.summary,
    onclick: async () => {
      try {
        const nextPayload = await api(`/api/characters/${encodeURIComponent(editor.id)}/preset`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ presetId: p.id, overwrite: false }),
        });
        await openEditor(editor.id);
        editor.payload = nextPayload;
        say(`已把「${p.name}」填入空白段落`);
      } catch (err) { say(err.message, true); }
    },
  }));

  const aiExpandBtn = el('button', {
    type: 'button',
    class: 'btn small primary',
    text: 'AI 构思扩写空白段',
    onclick: async () => {
      const concept = prompt('写一句角色设定/剧情核心（直接点确定也会按现有字段扩写）：', editor.draft.fields.description || editor.draft.name || '');
      if (concept === null) return;
      try {
        say('生成中…');
        await api(`/api/characters/${encodeURIComponent(editor.id)}/wizard`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ concept, name: editor.draft.name, presetId: 'caveduck', useLlm: true }),
        });
        await openEditor(editor.id);
        await loadList();
        say('已生成并填入 12 段与世界书');
      } catch (err) { say(err.message, true); }
    },
  });

  const newWorldBtn = el('button', {
    type: 'button',
    class: 'btn small',
    text: '+ 新建世界观',
    onclick: async () => {
      const wName = prompt('新世界观名称：');
      if (!wName || !wName.trim()) return;
      const wDesc = prompt('世界背景简介（可留空）：') ?? '';
      try {
        const w = await api('/api/worlds', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: wName.trim(), description: wDesc.trim() }),
        });
        await api(`/api/characters/${encodeURIComponent(editor.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ worldId: w.id }),
        });
        await openEditor(editor.id);
        say(`已创建并关联「${w.name}」`);
      } catch (err) { say(err.message, true); }
    },
  });

  const labels = {
    description: '设定（description）',
    personality: '性格（personality）',
    scenario: '当前场景（scenario）',
    first_mes: '主开场白（first_mes）',
    mes_example: '示例对话（mes_example）',
  };
  pane.append(
    el('h3', { text: '基础字段与写卡工具' }),
    el('div', { class: 'editor-toolbar' },
      el('div', { class: 'chips wrap' }, el('span', { class: 'dim tiny', text: '写卡预设（仅填空）：' }), ...presetChips),
      aiExpandBtn),
    el('div', { class: 'grid2' },
      el('label', { class: 'field' }, el('span', { text: '角色名称（name）' }), nameInput),
      el('label', { class: 'field' }, el('span', { text: '关联共享世界观' }),
        el('div', { class: 'field-row' }, worldSel, newWorldBtn))),
    el('p', { class: 'hint', text: '下面是 chara_card_v3 的主字段，SillyTavern 直接读它们；12 段和世界书在左侧栏切页编辑。' }),
    ...Object.entries(labels).map(([k, label]) => textField(
      label, editor.draft.fields[k], k === 'mes_example' ? 6 : 4,
      (v) => { editor.draft.fields[k] = v; markDirty(); },
    )),
  );
}

function renderGreetingsPane(pane) {
  const firstEl = textField(
    '主开场白（first_mes）',
    editor.draft.fields.first_mes,
    5,
    (v) => { editor.draft.fields.first_mes = v; markDirty(); },
  );

  const listBox = el('div', { class: 'derive-pane' });
  const paintAlts = () => {
    listBox.replaceChildren(...editor.draft.alternateGreetings.map((text, idx) => {
      const ta = el('textarea', { rows: '3', class: 'mono' });
      ta.value = text;
      ta.addEventListener('input', () => { editor.draft.alternateGreetings[idx] = ta.value; markDirty(); });
      return el('div', { class: 'entry-card' },
        el('div', { class: 'entry-head' },
          el('strong', { class: 'small', text: `备选开场白 #${idx + 1}` }),
          el('button', {
            type: 'button',
            class: 'btn tiny danger-ghost',
            text: '删除',
            onclick: () => {
              editor.draft.alternateGreetings.splice(idx, 1);
              markDirty();
              paintAlts();
            },
          })),
        ta);
    }));
  };
  paintAlts();

  pane.append(
    el('h3', { text: '多开场白管理' }),
    el('p', { class: 'hint', text: '写好主开场白和备选开场白，在角色详情页点「开始对话」前可直接切换不同开局。' }),
    firstEl,
    el('div', { class: 'row' },
      el('h4', { class: 'small', text: `备选开场白（${editor.draft.alternateGreetings.length}）` }),
      el('button', {
        type: 'button',
        class: 'btn small',
        text: '+ 添加备选开场白',
        onclick: () => {
          editor.draft.alternateGreetings.push('');
          markDirty();
          paintAlts();
        },
      })),
    listBox,
  );
}

function renderBookPane(pane) {
  const bookName = el('input', { type: 'text', value: editor.draft.book.name ?? '', placeholder: '角色世界书名称（可选）' });
  bookName.addEventListener('input', () => { editor.draft.book.name = bookName.value; markDirty(); });

  const listBox = el('div', { class: 'derive-pane' });
  const paintEntries = () => {
    const entries = editor.draft.book.entries;
    if (!entries.length) {
      listBox.replaceChildren(el('p', { class: 'dim small', text: '还没有世界书条目。点下方「+ 新增条目」写设定锚点或附属 NPC 词条。' }));
      return;
    }
    listBox.replaceChildren(...entries.map((e, idx) => {
      const nameIn = el('input', { type: 'text', value: e.name ?? '', placeholder: '条目名称（例如：洗衣房芸香）' });
      nameIn.addEventListener('input', () => { e.name = nameIn.value; markDirty(); });

      const keysIn = el('input', { type: 'text', value: Array.isArray(e.keys) ? e.keys.join(', ') : '', placeholder: '关键词，逗号分隔（如：芸香, 洗衣房）' });
      keysIn.addEventListener('input', () => {
        e.keys = keysIn.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        markDirty();
      });

      const constCb = el('input', { type: 'checkbox' });
      constCb.checked = !!e.constant;
      constCb.addEventListener('change', () => { e.constant = constCb.checked; markDirty(); });

      const enCb = el('input', { type: 'checkbox' });
      enCb.checked = e.enabled !== false;
      enCb.addEventListener('change', () => { e.enabled = enCb.checked; markDirty(); });

      const contentTa = el('textarea', { rows: '3', class: 'mono', placeholder: '命中关键词后自动注入世界设定的正文…' });
      contentTa.value = e.content ?? '';
      contentTa.addEventListener('input', () => { e.content = contentTa.value; markDirty(); });

      return el('div', { class: 'entry-card' },
        el('div', { class: 'entry-head' },
          el('span', { class: 'small', text: `条目 #${idx + 1}` }),
          el('div', { class: 'row' },
            el('label', { class: 'field check' }, constCb, el('span', { text: '常驻 (Always)' })),
            el('label', { class: 'field check' }, enCb, el('span', { text: '启用' })),
            el('button', {
              type: 'button',
              class: 'btn tiny danger-ghost',
              text: '删除',
              onclick: () => { entries.splice(idx, 1); markDirty(); paintEntries(); },
            }))),
        el('div', { class: 'grid2' },
          el('label', { class: 'field' }, el('span', { text: '名称' }), nameIn),
          el('label', { class: 'field' }, el('span', { text: '触发关键词' }), keysIn)),
        el('label', { class: 'field' }, el('span', { text: '内容' }), contentTa));
    }));
  };
  paintEntries();

  pane.append(
    el('h3', { text: '世界书（Character Book / User Notes）' }),
    el('p', { class: 'hint', text: '最近 4 轮对话或本轮输入命中触发关键词时自动注入提示词；勾选「常驻」则每轮固定注入。' }),
    el('label', { class: 'field' }, el('span', { text: '世界书标题' }), bookName),
    el('div', { class: 'row' },
      el('button', {
        type: 'button',
        class: 'btn small',
        text: '+ 新增词条',
        onclick: () => {
          editor.draft.book.entries.push({ name: '', keys: [], content: '', constant: false, enabled: true });
          markDirty();
          paintEntries();
        },
      })),
    listBox,
  );
}

function linesOf(list) { return list.join('\n'); }
function parseLines(text) {
  return String(text ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
}
function parseKv(text) {
  const out = {};
  for (const line of parseLines(text)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function renderWidgetPane(pane) {
  const w = editor.draft.widget;
  const template = el('textarea', { rows: '8', class: 'mono' });
  template.value = w.template ?? '';
  template.addEventListener('input', () => { w.template = template.value; markDirty(); });

  const vars = el('textarea', { rows: '5', class: 'mono' });
  vars.value = linesOf(w.stateVars ?? []);
  vars.addEventListener('input', () => {
    w.stateVars = parseLines(vars.value).filter((v) => !v.startsWith('txt_'));
    markDirty();
  });

  const labels = el('textarea', { rows: '4', class: 'mono' });
  labels.value = Object.entries(w.labels ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
  labels.addEventListener('input', () => { w.labels = parseKv(labels.value); markDirty(); });

  const doc = el('textarea', { rows: '4', class: 'mono' });
  doc.value = Object.entries(w.varDoc ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
  doc.addEventListener('input', () => { w.varDoc = parseKv(doc.value); markDirty(); });

  const output = el('pre', { class: 'mono preview', text: '' });
  const preview = () => {
    output.textContent = renderWidgetHtml(
      { template: w.template, labels: w.labels, entryLabels: {} },
      { TIME: '20:05', DATE: '11月4日', MEMO: '示例备忘录', AFF_A: 42 },
    ) || '（模板为空：状态栏不启用）';
  };
  template.addEventListener('input', preview);
  labels.addEventListener('input', preview);
  preview();

  const quickWidgetBtn = el('button', {
    type: 'button',
    class: 'btn small',
    text: '填入默认状态栏模板（TIME/DATE/AFF_A/MEMO）',
    onclick: () => {
      if (w.template?.trim() && !confirm('覆盖当前未保存的状态栏草稿吗？')) return;
      w.template = '<div class="status-card">\n  <div><strong>{{txt_time}}</strong> {{DATE}} {{TIME}}</div>\n  <div><strong>{{txt_aff}}</strong> {{AFF_A}}</div>\n  <div><strong>{{txt_memo}}</strong> {{MEMO}}</div>\n</div>';
      w.stateVars = ['DATE', 'TIME', 'AFF_A', 'MEMO'];
      w.labels = { txt_time: '时刻', txt_aff: '好感', txt_memo: '心迹' };
      w.varDoc = { DATE: '日期', TIME: 'HH:MM 只进不退', AFF_A: '0-100好感整数', MEMO: '心理备忘' };
      markDirty();
      renderEditor();
    },
  });

  pane.append(
    el('h3', { text: '状态栏' }),
    el('div', { class: 'row' }, quickWidgetBtn),
    el('p', { class: 'hint', text: '模板是作者 HTML，模型只填变量；{{txt_*}} 用下面的文案，{{VAR}} 用模型给的值。留空模板即关闭状态栏。' }),
    el('label', { class: 'field' }, el('span', { text: '模板（HTML）' }), template),
    el('label', { class: 'field' }, el('span', { text: '字段表（一行一个，模型可填）' }), vars),
    el('label', { class: 'field' }, el('span', { text: '文案（txt_xxx=文字）' }), labels),
    el('label', { class: 'field' }, el('span', { text: '字段说明（VAR=说明）' }), doc),
    el('h3', { text: '预览（示例值）' }), output,
  );
}

async function saveEditor() {
  if (!editor.id) return;
  const id = encodeURIComponent(editor.id);
  try {
    if (editor.active === 'fields') {
      editor.payload = await api(`/api/characters/${id}/fields`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fields: { ...editor.draft.fields, name: editor.draft.name } }),
      });
      await loadList();
    } else if (editor.active === 'greetings') {
      editor.payload = await api(`/api/characters/${id}/greetings`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          first_mes: editor.draft.fields.first_mes,
          alternate_greetings: editor.draft.alternateGreetings,
        }),
      });
    } else if (editor.active === 'book') {
      editor.payload = await api(`/api/characters/${id}/book`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: editor.draft.book.name,
          entries: editor.draft.book.entries,
        }),
      });
    } else if (editor.active === 'widget') {
      editor.payload = await api(`/api/characters/${id}/widget`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          widget: {
            template: editor.draft.widget.template,
            stateVars: editor.draft.widget.stateVars,
            labels: editor.draft.widget.labels,
            varDoc: editor.draft.widget.varDoc,
          },
        }),
      });
    } else {
      editor.payload = await api(`/api/characters/${id}/sections`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sections: { [editor.active]: editor.draft.sections[editor.active] } }),
      });
    }
    editor.dirty = false;
    renderEditor();
    say('已保存');
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 设置
let providerCatalog = [];
let gatewayCatalog = [];
let settingsMeta = { hasKey: false, maskedKey: '', clearingKey: false, sources: {} };

function formatHeaders(obj) {
  return Object.entries(obj ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n');
}

/** 把 "Key: Value" 多行文本解析成对象。服务端还会再校验一次。 */
function parseHeaderText(text) {
  const out = {};
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i <= 0) throw new Error(`请求头格式不对（要 Key: Value）：${line.slice(0, 40)}`);
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** 值是从哪来的：文件/默认/演示/被环境变量覆盖，直接写在字段标签上。 */
function markSource(field, source) {
  const node = $(`#src-${field}`);
  if (!node) return;
  node.removeAttribute('data-from');
  node.hidden = false;
  const label = !source || source === 'file' ? ''
    : source.startsWith('env:') ? `${source.slice(4)} 覆盖`
      : source === 'demo' ? '演示'
        : source === 'default' ? '默认'
          : '';
  node.textContent = label;
  node.hidden = !label;
  if (source?.startsWith('env:')) node.dataset.from = 'env';
  else if (source === 'demo') node.dataset.from = 'demo';
}

const HEADER_PRESETS = [
  { label: 'OpenCode Go', lines: ['x-opencode-session: caveduck-local'] },
  { label: 'OpenRouter 统计头', lines: ['x-title: caveduck', 'http-referer: http://127.0.0.1:8787'] },
  { label: 'Anthropic 版本', lines: ['anthropic-version: 2023-06-01'] },
];

function renderGatewayChips() {
  const box = $('#gateway-chips');
  box.replaceChildren(...gatewayCatalog.map((g) => el('button', {
    class: 'chip', type: 'button', text: g.label, title: g.note || '',
    onclick: () => applyGateway(g),
  })));
}

function renderHeaderPresets() {
  const box = $('#header-presets');
  box.replaceChildren(...HEADER_PRESETS.map((p) => el('button', {
    class: 'chip', type: 'button', text: p.label,
    onclick: () => {
      const ta = $('#settings-form').elements.headers;
      const cur = new Set(parseLines(ta.value));
      for (const line of p.lines) cur.add(line);
      ta.value = [...cur].join('\n');
    },
  })));
}

function syncOutputs() {
  const f = $('#settings-form');
  $('#out-temp').textContent = Number(f.elements.temperature.value).toFixed(1);
  $('#out-maxTokens').textContent = f.elements.maxTokens.value;
}

async function openSettings() {
  try {
    const s = await api('/api/settings');
    const f = $('#settings-form');
    providerCatalog = s.providers ?? [];
    gatewayCatalog = s.gateways ?? [];
    settingsMeta = { hasKey: !!s.hasKey, maskedKey: s.apiKey ?? '', clearingKey: false, sources: s.sources ?? {} };

    const sel = f.elements.provider;
    sel.replaceChildren(...providerCatalog.map((p) => el('option', { value: p.id, text: p.label })));
    sel.value = s.provider ?? 'openai';

    f.elements.baseUrl.value = s.baseUrl ?? '';
    f.elements.model.value = s.model ?? '';
    f.elements.headers.value = formatHeaders(s.headers);
    f.elements.temperature.value = s.temperature ?? 1;
    f.elements.maxTokens.value = s.maxTokens ?? 900;
    f.elements.budget.value = s.budget ?? 12000;
    f.elements.historyLimit.value = s.historyLimit ?? 24;
    f.elements.apiKey.value = '';
    f.elements.apiKey.placeholder = s.hasKey ? `${s.apiKey}（已保存，留空不改）` : 'sk-…';

    for (const [field, source] of Object.entries(s.sources ?? {})) markSource(field, source);

    const notes = $('#settings-notes');
    const list = [...(s.notes ?? [])];
    if (s.demoMode) list.push('当前实例是用 --fake 起的（演示模式）。它只影响「没存过配置」的情况，你保存的值仍然优先。');
    notes.hidden = list.length === 0;
    notes.textContent = list.join('\n');

    renderGatewayChips();
    renderHeaderPresets();
    syncOutputs();
    $('#model-hint').textContent = '模型名手打容易错，点「拉取列表」从网关取。';
    $('#model-hint').classList.remove('err');
    $('#settings-hint').textContent = s.hasKey
      ? '已配置 key。'
      : '还没配 key：填一个，或者在自定义请求头里写 Authorization。';
    $('#settings-dialog').showModal();
  } catch (err) { say(err.message, true); }
}

/** 一键网关：把协议、地址、模型、请求头一起填好。 */
function applyGateway(g) {
  const f = $('#settings-form');
  f.elements.provider.value = g.provider;
  f.elements.baseUrl.value = g.baseUrl || '';
  f.elements.model.value = g.model || '';
  f.elements.headers.value = formatHeaders(g.headers);
  for (const field of ['provider', 'baseUrl', 'model', 'headers']) markSource(field, 'draft');
  $('#model-hint').textContent = g.note || '';
  $('#model-hint').classList.remove('err');
}

/** 切协议时，只把「还是默认值 / 空」的地址与模型换成该家的默认值。 */
function applyProviderDefaults(id) {
  const f = $('#settings-form');
  const next = providerCatalog.find((x) => x.id === id);
  if (!next) return;
  const defaults = new Set(providerCatalog.flatMap((p) => [p.defaultBaseUrl, p.defaultModel]).filter(Boolean));
  const baseEl = f.elements.baseUrl;
  const modelEl = f.elements.model;
  if (!baseEl.value.trim() || defaults.has(baseEl.value.trim())) baseEl.value = next.defaultBaseUrl || '';
  if (!modelEl.value.trim() || defaults.has(modelEl.value.trim())) modelEl.value = next.defaultModel || '';
  baseEl.placeholder = next.defaultBaseUrl || '';
  modelEl.placeholder = next.defaultModel || '';
  $('#settings-hint').textContent = next.needsKey
    ? '这家需要 API key（或者请求头里带鉴权）。'
    : '内置假模型：不联网，用来验证界面。';
}

/** 用「还没保存的草稿值」去问网关要模型列表，保存前就能试通不通。 */
async function fetchModels() {
  const f = $('#settings-form');
  const btn = $('#model-fetch');
  const hint = $('#model-hint');
  hint.classList.remove('err');
  btn.disabled = true;
  btn.textContent = '拉取中…';
  try {
    const body = {
      provider: f.elements.provider.value,
      baseUrl: f.elements.baseUrl.value.trim(),
    };
    const key = f.elements.apiKey.value.trim();
    if (key) body.apiKey = key;
    try { body.headers = parseHeaderText(f.elements.headers.value); } catch { /* 让服务端报错 */ }

    const out = await api('/api/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const list = $('#model-options');
    list.replaceChildren(...(out.items ?? []).map((m) => el('option', { value: m.id, label: m.label })));
    const names = (out.items ?? []).map((m) => m.id);
    if (!f.elements.model.value.trim() && names.length) f.elements.model.value = names[0];
    hint.textContent = names.length
      ? `拿到 ${names.length} 个模型：${names.slice(0, 4).join('、')}${names.length > 4 ? ' …' : ''}（点模型框可选）`
      : '网关回了空列表。';
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally {
    btn.disabled = false;
    btn.textContent = '拉取列表';
  }
}

async function saveSettings() {
  const f = $('#settings-form');
  const num = (name) => Number(f.elements[name].value);
  const patch = {
    baseUrl: f.elements.baseUrl.value.trim(),
    temperature: num('temperature'),
    maxTokens: num('maxTokens'),
    budget: num('budget'),
    historyLimit: num('historyLimit'),
  };

  // 演示模式（--fake）带来的值不能顺手存进文件：否则下次正常启动还是假模型。
  // 用户真的选了别的，才把这一项写出去。
  const fromDemo = (field, value, demoValue) => settingsMeta.sources?.[field] === 'demo'
    && value === demoValue;
  if (!fromDemo('provider', f.elements.provider.value, 'fake')) {
    patch.provider = f.elements.provider.value;
  }
  if (!fromDemo('model', f.elements.model.value.trim(), 'fake-echo')) {
    patch.model = f.elements.model.value.trim();
  }

  try {
    patch.headers = parseHeaderText(f.elements.headers.value);
  } catch (err) { say(err.message, true); return; }

  const key = f.elements.apiKey.value.trim();
  if (key) patch.apiKey = key;
  else if (settingsMeta.clearingKey) patch.apiKey = '';

  try {
    const saved = await api('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    $('#settings-dialog').close();
    say('已保存');
    if (saved?.notes?.length) setTimeout(() => say(saved.notes[0], true), 400);
    if (state.chatId) updateMeta(state.chat ?? {});
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 提卡 / 建卡向导 & 会话旋钮
function switchDeriveTab(tab) {
  const isDerive = tab === 'derive';
  $('#tab-derive').setAttribute('aria-pressed', isDerive ? 'true' : 'false');
  $('#tab-wizard').setAttribute('aria-pressed', isDerive ? 'false' : 'true');
  $('#pane-derive').hidden = !isDerive;
  $('#pane-wizard').hidden = isDerive;
}

function openDeriveDialog(tab = 'derive') {
  switchDeriveTab(tab);
  $('#derive-preview').hidden = true;
  $('#derive-status').textContent = '';
  $('#derive-dialog').showModal();
}

async function runDerive({ save = false } = {}) {
  const text = $('#derive-text').value;
  if (!text.trim()) { say('先粘贴或选一个记录/JSON文件', true); return; }
  const btn = save ? $('#derive-save-btn') : $('#derive-preview-btn');
  btn.disabled = true;
  try {
    const out = await api('/api/characters/derive', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        name: $('#derive-name').value.trim(),
        format: $('#derive-format').value,
        presetId: $('#derive-preset').value || undefined,
        useLlm: $('#derive-llm').checked ? 'auto' : 'never',
        save,
      }),
    });
    if (save && out.character) {
      $('#derive-dialog').close();
      await loadList();
      say(`已提卡入库：${out.character.name}`);
      location.hash = `#/edit/${encodeURIComponent(out.character.id)}`;
      return;
    }
    const filled = (out.stats ?? []).filter((s) => s.filled).length;
    const prev = $('#derive-preview');
    prev.hidden = false;
    prev.textContent = [
      `识别格式：${out.sourceFormat} · 角色名：${out.card?.data?.name ?? '未命名'}`,
      `12段已填：${filled}/12 · 世界书：${out.loreCount} 条 · 对话轮：${out.transcriptCount} · 状态轨迹：${out.stateTrajectory?.length ?? 0}`,
      out.usedLlm ? '已调用当前模型补全归纳。' : '使用本地结构化直抽解析。',
      ...(out.warnings?.length ? [`提示：${out.warnings.join('；')}`] : []),
      '',
      out.fields?.description ? `描述摘要：${out.fields.description.slice(0, 240)}` : '',
    ].filter(Boolean).join('\n');
    $('#derive-status').textContent = `解析完成（${out.sourceFormat}）`;
  } catch (err) {
    say(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function runWizard({ useLlm = false } = {}) {
  const name = $('#wiz-name').value.trim();
  const concept = $('#wiz-concept').value.trim();
  const presetId = $('#wiz-preset').value;
  if (useLlm && !concept && !name) { say('写一句角色名字或构思', true); return; }
  const btn = useLlm ? $('#wiz-ai-btn') : $('#wiz-blank-btn');
  btn.disabled = true;
  try {
    const out = await api('/api/characters/wizard', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, concept, presetId, useLlm, save: true }),
    });
    $('#derive-dialog').close();
    await loadList();
    say(`已建卡：${out.character?.name ?? '未命名'}`);
    if (out.warnings?.length) setTimeout(() => say(out.warnings[0], true), 500);
    if (out.character) location.hash = `#/edit/${encodeURIComponent(out.character.id)}`;
  } catch (err) {
    say(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

function openPrefsDialog() {
  if (!state.chatId || !state.chat) return;
  const k = state.chat.knobs ?? {};
  $('#pref-positive-bias').value = k.positiveBiasLevel ?? 'default';
  $('#pref-impersonation').value = k.userImpersonationLevel ?? 'moderate';
  $('#pref-context-relay').value = k.contextRelayMode ?? 'off';
  $('#prefs-world').textContent = state.chat.world
    ? `当前关联共享世界观：${state.chat.world.name}（${state.chat.world.loreCount} 条世界书会自动按关键词激活）`
    : '当前角色未绑定共享世界观；仅角色自带 world/character_book 会参与关键词激活。';
  $('#prefs-dialog').showModal();
}

async function savePrefs() {
  if (!state.chatId) return;
  try {
    const updated = await api(`/api/chats/${encodeURIComponent(state.chatId)}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        positiveBiasLevel: $('#pref-positive-bias').value,
        userImpersonationLevel: $('#pref-impersonation').value,
        contextRelayMode: $('#pref-context-relay').value,
      }),
    });
    state.chat = updated;
    $('#prefs-dialog').close();
    say('会话偏好已更新');
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 事件
$('#import-btn').addEventListener('click', () => fileInput.click());
$('#empty-import')?.addEventListener('click', () => fileInput.click());
$('#open-derive')?.addEventListener('click', () => openDeriveDialog('derive'));
$('#empty-derive')?.addEventListener('click', () => openDeriveDialog('wizard'));
$('#derive-close')?.addEventListener('click', () => $('#derive-dialog').close());
$('#tab-derive')?.addEventListener('click', () => switchDeriveTab('derive'));
$('#tab-wizard')?.addEventListener('click', () => switchDeriveTab('wizard'));
$('#derive-pick-file')?.addEventListener('click', () => $('#derive-file').click());
$('#derive-file')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  $('#derive-text').value = await f.text();
  if (!$('#derive-name').value.trim()) $('#derive-name').value = f.name.replace(/\.[^.]+$/, '');
  e.target.value = '';
});
$('#derive-preview-btn')?.addEventListener('click', () => runDerive({ save: false }));
$('#derive-save-btn')?.addEventListener('click', () => runDerive({ save: true }));
$('#wiz-blank-btn')?.addEventListener('click', () => runWizard({ useLlm: false }));
$('#wiz-ai-btn')?.addEventListener('click', () => runWizard({ useLlm: true }));
$('#open-prefs')?.addEventListener('click', openPrefsDialog);
$('#prefs-close')?.addEventListener('click', () => $('#prefs-dialog').close());
$('#prefs-cancel')?.addEventListener('click', () => $('#prefs-dialog').close());
$('#prefs-save')?.addEventListener('click', savePrefs);
fileInput.addEventListener('change', () => { importFiles(fileInput.files); fileInput.value = ''; });
$('#back').addEventListener('click', () => { location.hash = '#/'; });
$('#send').addEventListener('click', send);
$('#stop').addEventListener('click', () => state.controller?.abort());
$('#prompt-inspect').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openPromptInspector(); });
$('#prompt-close').addEventListener('click', () => $('#prompt-dialog').close());
$('#open-settings').addEventListener('click', openSettings);
$('#open-settings-chat').addEventListener('click', openSettings);
$('#mobile-settings').addEventListener('click', openSettings);
$('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
$('#settings-provider').addEventListener('change', (e) => applyProviderDefaults(e.target.value));
$('#open-memory').addEventListener('click', openMemory);
$('#memory-close').addEventListener('click', () => $('#memory-dialog').close());
$('#memory-close2').addEventListener('click', () => $('#memory-dialog').close());
$('#memory-refresh').addEventListener('click', refreshMemory);
$('#memory-compact').addEventListener('click', compactMemory);
$('#memory-add').addEventListener('click', addMemoryItem);
$('#new-chat').addEventListener('click', () => { if (state.chat) startChat(state.chat.characterId); });
$('#settings-save').addEventListener('click', (e) => { e.preventDefault(); saveSettings(); });
$('#model-fetch').addEventListener('click', fetchModels);
$('#key-clear').addEventListener('click', () => {
  const f = $('#settings-form');
  f.elements.apiKey.value = '';
  settingsMeta.clearingKey = true;
  f.elements.apiKey.placeholder = '保存后清除已存 key';
  say('保存后生效');
});
$('#settings-form').elements.temperature.addEventListener('input', syncOutputs);
$('#settings-form').elements.maxTokens.addEventListener('input', syncOutputs);

// 左栏（移动端）
$('#rail-open').addEventListener('click', openRail);
$('#rail-close').addEventListener('click', closeRail);
$('#scrim').addEventListener('click', closeRail);

inputEl.addEventListener('input', () => {
  syncSendState();
  // field-sizing: content 已能自适应高度；只在老浏览器里用 JS 兜底
  if (!window.CSS?.supports?.('field-sizing', 'content')) {
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(inputEl.scrollHeight, 200)}px`;
  }
});
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});

let searchTimer = null;
search.addEventListener('input', () => {
  state.q = search.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadList().catch((e) => say(e.message, true)), 180);
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
  dragDepth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  importFiles(e.dataTransfer.files);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (document.body.classList.contains('rail-open')) closeRail();
  }
});

// ---------------------------------------------------------------- 路由
async function route() {
  const hash = location.hash;
  const card = /^#\/c\/(.+)$/.exec(hash);
  const chat = /^#\/chat\/(.+)$/.exec(hash);
  const edit = /^#\/edit\/(.+)$/.exec(hash);

  // 先只切外壳（同步，给 View Transition 一个干净的快照），再加载数据
  withViewTransition(() => {
    if (edit) showView('editor', '编辑');
    else if (chat) showView('chat', '对话');
    else if (card) showView('card', '角色');
    else showView('home', 'caveduck');
  });

  if (edit) {
    await ensureList();
    await openEditor(decodeURIComponent(edit[1]));
  } else if (chat) {
    await ensureList();
    await showChat(decodeURIComponent(chat[1]));
  } else if (card) {
    await ensureList();
    await openCard(decodeURIComponent(card[1]));
  } else {
    await showHome();
  }
  clearHeroNames();
  state.hasRouted = true;
}

window.addEventListener('hashchange', () => { route().catch((err) => say(err.message, true)); });
route().catch((err) => say(err.message, true));

// 编辑器按钮
$('#editor-back').addEventListener('click', () => {
  if (editor.dirty && !confirm('有改动没保存，确定离开？')) return;
  location.hash = editor.id ? `#/c/${encodeURIComponent(editor.id)}` : '#/';
});
$('#editor-save').addEventListener('click', saveEditor);

// ---------------------------------------------------------------- 主题
// auto 跟随系统；light / dark 手动钉住。写在 <html style="color-scheme"> 上，
// CSS 里的 light-dark() 与原生控件（滚动条、输入框）会一起跟着变。
const THEME_KEY = 'caveduck-theme';
const THEME_LABEL = { auto: '自动', light: '亮', dark: '暗' };

function applyTheme(mode, { persist = true } = {}) {
  const m = ['auto', 'light', 'dark'].includes(mode) ? mode : 'auto';
  document.documentElement.style.colorScheme = m === 'auto' ? 'light dark' : m;
  const btn = $('#theme-toggle');
  if (btn) {
    btn.textContent = THEME_LABEL[m];
    btn.setAttribute('aria-label', `主题：${THEME_LABEL[m]}（点击切换）`);
  }
  if (persist) { try { localStorage.setItem(THEME_KEY, m); } catch { /* 隐私模式 */ } }
}

$('#theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.style.colorScheme;
  const next = cur === 'light dark' || cur === '' ? 'light' : cur === 'light' ? 'dark' : 'auto';
  withViewTransition(() => applyTheme(next));
});

// ?theme=dark 只影响这一次渲染，不写 localStorage —— 截图与回归脚本用
const themeParam = new URLSearchParams(location.search).get('theme');
if (themeParam) {
  applyTheme(themeParam, { persist: false });
} else {
  try { applyTheme(localStorage.getItem(THEME_KEY) || 'auto'); } catch { applyTheme('auto'); }
}
