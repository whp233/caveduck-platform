// 前端：卡库（列表 + 详情抽屉 + 拖拽导入）+ 对话（SSE 流式）。原生 ES 模块，无构建。
//
// 两个视图靠 hash 路由：#/ 卡库，#/chat/<id> 对话。
// 对话的流式走 fetch + ReadableStream 自己解 SSE（EventSource 不支持 POST）。
const $ = (sel) => document.querySelector(sel);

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
};

const grid = $('#grid');
const empty = $('#empty');
const drawer = $('#drawer');
const drawerBody = $('#drawer-body');
const toast = $('#toast');
const search = $('#search');
const fileInput = $('#file');
const viewList = $('#view-list');
const viewChat = $('#view-chat');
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
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style') node.setAttribute('style', v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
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

// ---------------------------------------------------------------- 卡库列表
function renderGrid() {
  grid.replaceChildren();
  empty.hidden = state.items.length > 0;
  for (const it of state.items) {
    const s = it.summary ?? {};
    const initial = (it.name || '?').slice(0, 1);
    const thumb = el('div', { class: 'thumb' });
    if (it.avatarUrl) {
      const img = el('img', { src: it.avatarUrl, alt: '', loading: 'lazy' });
      img.addEventListener('error', () => { img.remove(); thumb.textContent = initial; });
      thumb.append(img);
    } else {
      thumb.textContent = initial;
    }

    grid.append(el('article', {
      class: 'card',
      tabindex: '0',
      dataset: { cardId: it.id },
      onclick: () => openCard(it.id),
      onkeydown: (e) => { if (e.key === 'Enter') openCard(it.id); },
    },
    thumb,
    el('div', { class: 'meta' },
      el('div', { class: 'name', text: it.name }),
      el('div', { class: 'tags' }, (s.tags ?? []).slice(0, 3).map((t) => el('span', { class: 'tag', text: t }))),
      el('div', { class: 'stat', text: `${s.chars ?? 0} 字 · ${(s.greetingCount ?? 0) + 1} 个开场白 · ${it.chatCount ?? 0} 会话` })),
    ));
  }
}

async function loadList() {
  const qs = state.q ? `?q=${encodeURIComponent(state.q)}` : '';
  const data = await api(`/api/characters${qs}`);
  state.items = data.items ?? [];
  renderGrid();
}

// ---------------------------------------------------------------- 详情抽屉
async function openCard(id) {
  state.openId = id;
  drawer.hidden = false;
  drawerBody.replaceChildren(el('p', { class: 'dim', text: '载入中…' }));
  try {
    const [d, chatList] = await Promise.all([
      api(`/api/characters/${encodeURIComponent(id)}`),
      api(`/api/chats?characterId=${encodeURIComponent(id)}`),
    ]);
    renderDetail(d, chatList.items ?? []);
  } catch (err) {
    drawerBody.replaceChildren(el('p', { class: 'notice warn', text: err.message }));
  }
}

function renderDetail(d, sessions = []) {
  const s = d.summary;
  const sections = Object.entries(s.sections).filter(([, n]) => n > 0);

  const actions = el('div', { class: 'row' },
    ...['png', 'charx', 'json'].map((fmt) => el('a', {
      class: 'btn small',
      href: `/api/characters/${encodeURIComponent(d.id)}/export?format=${fmt}`,
      download: '',
      text: `导出 ${fmt.toUpperCase()}`,
    })),
    el('button', { class: 'btn small', text: '复制', onclick: () => duplicate(d.id) }),
    el('button', { class: 'btn small danger', text: '删除', onclick: () => removeCard(d.id, d.name) }),
  );

  const sessionList = el('div', { class: 'sessions' },
    sessions.length
      ? sessions.map((c) => el('button', {
        class: 'session',
        onclick: () => { location.hash = `#/chat/${c.id}`; drawer.hidden = true; },
      },
      el('span', { class: 'session-title', text: c.title }),
      el('span', { class: 'dim', text: `${c.messageCount} 条` })))
      : el('p', { class: 'dim', text: '还没有会话。' }));

  const notices = [];
  if (d.check?.warnings?.length) {
    notices.push(el('div', { class: 'notice warn' },
      '校验提示：', el('br'),
      d.check.warnings.map((w) => el('div', { text: `· ${w}` }))));
  }

  drawerBody.replaceChildren(
    el('h2', { text: d.name }),
    el('div', { class: 'id', text: d.id }),
    el('div', { class: 'tags', style: 'margin-top:10px' },
      [s.spec, ...(s.tags ?? [])].filter(Boolean).map((t) => el('span', { class: 'tag', text: t }))),
    el('div', { class: 'excerpt', text: s.excerpt || '（没有 description）' }),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', text: '开始对话', onclick: () => startChat(d.id) }),
      el('button', { class: 'btn', text: '编辑', onclick: () => { drawer.hidden = true; location.hash = `#/edit/${d.id}`; } }),
      el('span', { class: 'tag', text: `${s.chars} 字` }),
      el('span', { class: 'tag', text: `${s.greetingCount + 1} 个开场白` }),
      el('span', { class: 'tag', text: `${s.bookEntries} 条世界书` }),
      el('span', { class: 'tag', text: d.avatarUrl ? '有立绘' : '无立绘' })),
    el('h4', { text: '会话' }),
    sessionList,
    actions,
    ...notices,
    el('div', { class: 'sections' },
      sections.map(([k, n]) => el('div', {}, el('span', { text: k }), el('span', { text: `${n} 字` })))),
  );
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
    drawer.hidden = true;
    state.openId = null;
    await loadList();
    say('已删除');
  } catch (err) { say(err.message, true); }
}

async function startChat(characterId) {
  try {
    const chat = await api('/api/chats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterId }),
    });
    // 让卡片缩略图和对话页头像共享一个 view-transition-name：点进去时是「同一张图长大」
    state.heroCardId = characterId;
    const thumb = document.querySelector(`.card[data-card-id="${characterId}"] .thumb`);
    if (thumb) thumb.style.viewTransitionName = 'hero';
    drawer.hidden = true;
    location.hash = `#/chat/${chat.id}`;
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

// ---------------------------------------------------------------- 对话视图
function showList() {
  state.chatId = null;
  state.chat = null;
  viewChat.hidden = true;
  const ev = $('#view-editor');
  if (ev) ev.hidden = true;
  viewList.hidden = false;
  document.body.classList.remove('in-chat', 'in-editor');
  document.title = 'caveduck';
  loadList().catch((err) => say(err.message, true));
}

// ---------------------------------------------------------------- 卡编辑器（M5）
const editor = {
  id: null, payload: null, active: 'basic', dirty: false, draft: null,
};

function markDirty() {
  editor.dirty = true;
  const tag = $('#editor-dirty');
  if (tag) tag.hidden = false;
}

async function openEditor(cardId) {
  const payload = await api(`/api/characters/${encodeURIComponent(cardId)}/editor`);
  editor.id = cardId;
  editor.payload = payload;
  editor.active = 'basic';
  editor.dirty = false;
  editor.draft = {
    sections: structuredClone(payload.sections),
    fields: { ...payload.fields },
    widget: {
      template: payload.widget?.template ?? '',
      stateVars: [...(payload.widget?.state_vars ?? [])],
      labels: { ...(payload.widget?.labels ?? {}) },
      varDoc: { ...(payload.widget?.var_doc ?? {}) },
    },
  };
  viewList.hidden = true;
  viewChat.hidden = true;
  $('#view-editor').hidden = false;
  document.body.classList.add('in-editor');
  document.body.classList.remove('in-chat');
  document.title = `编辑 · ${payload.name}`;
  $('#editor-title').textContent = payload.name || '未命名';
  renderEditor();
}

function editorNavItems() {
  const items = [{ key: 'fields', label: '基础字段', hint: '大口袋' }];
  for (const def of editor.payload.defs) items.push({ key: def.key, label: def.label });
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
  else if (editor.active === 'widget') renderWidgetPane(pane);
  else renderSectionPane(pane, editor.active);

  $('#editor-dirty').hidden = !editor.dirty;
  $('#editor-sub').textContent = `${editor.payload.stats.filter((s) => s.filled).length}/12 段已填 · 保存后才进提示词`;
}

function editorCount(key) {
  if (key === 'fields') {
    const n = Object.values(editor.draft.fields).join('').length;
    return n ? `${n}字` : '';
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

function renderSectionPane(pane, key) {
  const def = editor.payload.defs.find((d) => d.key === key);
  if (!def) return;
  pane.append(
    el('h3', { text: def.label }),
    el('p', { class: 'hint', text: '这些段落会按顺序进「角色」段；留空即不出现。' }),
    ...def.fields.map((f) => textField(
      f.hint ? `${f.label} · ${f.hint}` : f.label,
      editor.draft.sections[key]?.[f.key],
      f.rows ?? 4,
      (v) => { editor.draft.sections[key][f.key] = v; markDirty(); },
    )),
  );
}

function renderFieldsPane(pane) {
  const labels = {
    description: '设定（description）',
    personality: '性格（personality）',
    scenario: '当前场景（scenario）',
    first_mes: '开场白（first_mes）',
    mes_example: '示例对话（mes_example）',
  };
  pane.append(
    el('h3', { text: '基础字段' }),
    el('p', { class: 'hint', text: '这些是 chara_card_v3 的主字段，SillyTavern 直接读它们。' }),
    ...Object.entries(labels).map(([k, label]) => textField(
      label, editor.draft.fields[k], k === 'mes_example' ? 6 : 4,
      (v) => { editor.draft.fields[k] = v; markDirty(); },
    )),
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
    const merged = { ...(editor.payload.sections ? {} : {}), ...{} };
    output.textContent = renderWidgetHtml(
      { template: w.template, labels: w.labels, entryLabels: {} },
      { TIME: '20:05', DATE: '11月4日', MEMO: '示例备忘录', AFF_A: 42 },
    ) || '（模板为空：状态栏不启用）';
  };
  template.addEventListener('input', preview);
  labels.addEventListener('input', preview);
  preview();

  pane.append(
    el('h3', { text: '状态栏' }),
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
        body: JSON.stringify({ fields: editor.draft.fields }),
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

async function showChat(chatId) {
  state.chatId = chatId;
  viewList.hidden = true;
  const ev = $('#view-editor');
  if (ev) ev.hidden = true;
  viewChat.hidden = false;
  document.body.classList.add('in-chat');
  document.body.classList.remove('in-editor');
  messagesEl.replaceChildren(el('p', { class: 'dim', text: '载入中…' }));
  try {
    const chat = await api(`/api/chats/${encodeURIComponent(chatId)}`);
    state.chat = chat;
    document.title = `${chat.characterName} · caveduck`;
    $('#chat-character').textContent = chat.characterName;
    paintAvatar(chat);
    renderMessages(chat.messages ?? []);
    paintWidget(chat.state);
    updateMeta(chat);
    syncSendState();
    inputEl.focus();
  } catch (err) {
    messagesEl.replaceChildren(el('p', { class: 'notice warn', text: err.message }));
  }
}

/** 对话页头像：有立绘用立绘，没有就用名字首字；参与卡→对话的共享元素过渡。 */
function paintAvatar(chat) {
  const box = $('#chat-avatar');
  if (!box) return;
  box.replaceChildren();
  if (chat?.avatarUrl) {
    const img = el('img', { src: chat.avatarUrl, alt: '', style: 'inline-size:100%;block-size:100%;object-fit:cover;border-radius:50%' });
    box.append(img);
  } else {
    box.textContent = (chat?.characterName || '?').slice(0, 1);
  }
  if (state.heroCardId && state.heroCardId === chat?.characterId) {
    box.style.viewTransitionName = 'hero';
  }
}

function updateMeta(chat) {
  const bits = [];
  if (chat?.messages?.length) bits.push(`${chat.messages.length} 条消息`);
  if (chat?.memory?.summaryChars) bits.push(`摘要 ${chat.memory.summaryChars} 字`);
  bits.push(chat?.title ?? '新会话');
  $('#chat-meta').textContent = bits.join(' · ');
}

function bubble(m, { streaming = false, last = false } = {}) {
  const role = m.role === 'user' ? 'user' : 'assistant';
  const body = m.body || m.raw || '';
  const node = el('div', { class: `msg ${role}${streaming ? ' streaming' : ''}`, dataset: { id: m.id ?? '' } },
    el('div', { class: 'bubble', text: body || (streaming ? '' : '（空）') }),
    el('div', { class: 'stamp', text: m.createdAt ? fmtTime(m.createdAt) : (streaming ? '生成中…' : '') }));

  if (!streaming && m.id) {
    const actions = [];
    if (role === 'assistant') {
      actions.push(el('button', {
        class: 'link-btn', type: 'button', text: '重生成',
        onclick: () => regenerate(m.id),
      }));
      if (last) {
        actions.push(el('button', {
          class: 'link-btn', type: 'button', text: '续写',
          onclick: () => continueReply(),
        }));
      }
    } else {
      actions.push(el('button', {
        class: 'link-btn', type: 'button', text: '编辑',
        onclick: () => startEdit(node, m),
      }));
      actions.push(el('button', {
        class: 'link-btn', type: 'button', text: '从这重来',
        onclick: () => regenerate(m.id, { fromUser: true }),
      }));
    }
    actions.push(el('button', {
      class: 'link-btn', type: 'button', text: '复制',
      onclick: () => copyText(body),
    }));
    node.append(el('div', { class: 'msg-actions' }, actions));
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
      el('p', { text: '这是新会话。' }),
      el('p', { class: 'dim', text: '开场白、场景和角色设定已经在提示词里了；直接说第一句话，或者先点「模型」配好 API。' })));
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

/** 重生成 / 从某条用户消息重来。fromUser 时先用仅用户消息的位置当锚点。 */
async function regenerate(messageId, { fromUser = false } = {}) {
  if (state.streaming || !state.chatId) return;
  setStreaming(true);
  let failed = null;
  let streamNode = null;
  let text = '';

  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/regenerate`, { messageId }, (type, ev) => {
      if (type === 'rolled-back') {
        messagesEl.querySelectorAll('.msg[data-id]').forEach((n) => {
          if (Number(n.dataset.id) >= ev.removedFrom) n.remove();
        });
      } else if (type === 'delta') {
        if (!streamNode) {
          const node = el('div', { class: 'msg assistant streaming' }, el('div', { class: 'bubble', text: '' }));
          streamNode = node.querySelector('.bubble');
          messagesEl.append(node);
        }
        text += ev.text;
        streamNode.textContent = text;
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
    if (failed) messagesEl.append(el('div', { class: 'notice warn', text: `出错了：${failed}` }));
    await refreshChat();
  }
}

/** 续写：把增量接在最后一条助手气泡后面。 */
async function continueReply() {
  if (state.streaming || !state.chatId) return;
  const nodes = [...messagesEl.querySelectorAll('.msg.assistant')];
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
    if (failed) messagesEl.append(el('div', { class: 'notice warn', text: `出错了：${failed}` }));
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
  inputEl.style.height = '';
  setStreaming(true);
  messagesEl.querySelectorAll('.chat-hint').forEach((n) => n.remove());

  const placeholder = el('div', { class: 'msg user' },
    el('div', { class: 'bubble', text: content }),
    el('div', { class: 'stamp', text: fmtTime(Date.now()) }));
  messagesEl.append(placeholder, el('div', { class: 'chat-hint', id: 'thinking' }, el('p', { class: 'dim', text: '…' })));
  scrollToBottom(true);

  let streamBubble = null;
  let streamNode = null;
  let text = '';
  let failed = null;

  try {
    await streamSend(state.chatId, content, (type, ev) => {
      if (type === 'user' && ev.message) {
        placeholder.dataset.id = ev.message.id;
        placeholder.replaceChildren(el('div', { class: 'bubble', text: ev.message.body }));
      } else if (type === 'prompt') {
        renderPromptReport(ev.report);
        $('#thinking')?.remove();
      } else if (type === 'delta') {
        if (!streamBubble) {
          streamBubble = el('div', { class: 'msg assistant streaming' }, el('div', { class: 'bubble', text: '' }));
          streamNode = streamBubble.querySelector('.bubble');
          messagesEl.append(streamBubble);
        }
        text += ev.text;
        streamNode.textContent = text;
        scrollToBottom();
      } else if (type === 'error') {
        failed = ev.message;
      } else if (type === 'state') {
        paintWidget(ev.state);
        if (ev.dropped?.length) {
          console.warn('状态字段被丢弃：', ev.dropped);
        }
      } else if (type === 'message') {
        if (streamBubble && ev.message) {
          streamBubble.classList.remove('streaming');
          streamNode.textContent = ev.message.body;
          streamBubble.append(el('div', { class: 'stamp', text: fmtTime(ev.message.createdAt) }));
        } else if (ev.message && !streamBubble) {
          messagesEl.append(bubble(ev.message));
        }
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    $('#thinking')?.remove();
    setStreaming(false);
    if (failed) {
      messagesEl.append(el('div', { class: 'notice warn', text: `出错了：${failed}` }));
    }
    await refreshChat();
    scrollToBottom();
  }
}

function renderPromptReport(report) {
  if (!report) return;
  const lines = [
    `预算 ${report.budget} tok · 估算 ${report.used} · 剩余 ${report.remaining}`,
    `历史 ${report.historyKept}/${report.historyTotal} 条`,
    '',
    ...report.segments.map((s) => `${s.kept ? '✔' : '✘'} ${s.key.padEnd(14)} ${String(s.tokens).padStart(6)} tok  ${s.reason}`),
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
    const lines = [
      `模型：${j.model}（${j.provider}）· 估算 ${j.report.used}/${j.report.budget} tok`,
      '',
      '── 分段 ──',
      ...(j.segments ?? []).map((s) => `${s.kept ? '✔' : '✘'} ${s.key}  ${s.tokens} tok\n${s.text ? s.text : '（空）'}\n`),
      '── 最终 messages ──',
      ...j.messages.map((m, i) => `[${i}] ${m.role}（${m.content.length} 字）\n${m.content}`),
    ];
    $('#prompt-meta').textContent = `预算 ${j.report.budget} · 估算 ${j.report.used} · 历史 ${j.report.historyKept}/${j.report.historyTotal}`;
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
    el('span', { class: 'mem-text', text: it.content }),
    el('button', {
      class: 'btn small',
      text: it.pinned ? '取消钉' : '钉住',
      onclick: () => toggleMemory(it),
    }),
    el('button', {
      class: 'btn small danger',
      text: '删除',
      onclick: () => removeMemory(it),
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

// ---------------------------------------------------------------- 设置
let providerCatalog = [];

async function openSettings() {
  try {
    const s = await api('/api/settings');
    const f = $('#settings-form');
    for (const key of ['baseUrl', 'model', 'temperature', 'maxTokens', 'budget', 'historyLimit']) {
      if (f.elements[key]) f.elements[key].value = s[key] ?? '';
    }
    providerCatalog = s.providers ?? [];
    const sel = f.elements.provider;
    sel.replaceChildren(...providerCatalog.map((p) => el('option', { value: p.id, text: p.label })));
    sel.value = s.provider ?? 'openai';
    applyProviderDefaults(sel.value, { keepValues: true });

    f.elements.apiKey.value = '';
    f.elements.apiKey.placeholder = s.hasKey ? `${s.apiKey}（已保存，留空不改）` : 'sk-…';
    $('#settings-hint').textContent = s.hasKey ? '已配置 key。' : '还没配 key：填一个才能发消息。';
    $('#settings-dialog').showModal();
  } catch (err) { say(err.message, true); }
}

/** 切 provider 时把「还是默认值」的 Base URL / 模型换成该家的默认值。 */
function applyProviderDefaults(id, { keepValues = false } = {}) {
  const f = $('#settings-form');
  const next = providerCatalog.find((x) => x.id === id);
  if (!next) return;
  const defaults = new Set(providerCatalog.flatMap((p) => [p.defaultBaseUrl, p.defaultModel]).filter(Boolean));
  const baseEl = f.elements.baseUrl;
  const modelEl = f.elements.model;

  const baseVal = keepValues ? 'keep' : baseEl.value.trim();
  if (!keepValues && (!baseVal || defaults.has(baseVal))) baseEl.value = next.defaultBaseUrl || '';
  const modelVal = keepValues ? 'keep' : modelEl.value.trim();
  if (!keepValues && (!modelVal || defaults.has(modelVal))) modelEl.value = next.defaultModel || '';

  baseEl.placeholder = next.defaultBaseUrl || '';
  modelEl.placeholder = next.defaultModel || '';
  $('#settings-hint').textContent = next.needsKey
    ? '这家需要 API key。'
    : '本地假模型：不用 key，用来验证界面。';
}

async function saveSettings() {
  const f = $('#settings-form');
  const patch = { provider: f.elements.provider.value };
  for (const key of ['baseUrl', 'model', 'temperature', 'maxTokens', 'budget', 'historyLimit']) {
    const v = f.elements[key].value;
    if (v !== '') patch[key] = key === 'baseUrl' || key === 'model' ? v : Number(v);
  }
  const key = f.elements.apiKey.value.trim();
  if (key) patch.apiKey = key;
  try {
    await api('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    $('#settings-dialog').close();
    say('已保存');
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 事件
$('#import-btn').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { importFiles(fileInput.files); fileInput.value = ''; });
$('#close').addEventListener('click', () => { drawer.hidden = true; state.openId = null; });
$('#back').addEventListener('click', () => { location.hash = '#/'; });
$('#send').addEventListener('click', send);
$('#stop').addEventListener('click', () => state.controller?.abort());
$('#prompt-inspect')?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openPromptInspector(); });
$('#prompt-close')?.addEventListener('click', () => $('#prompt-dialog').close());
$('#open-settings').addEventListener('click', openSettings);
$('#settings-provider')?.addEventListener('change', (e) => applyProviderDefaults(e.target.value));
$('#open-memory').addEventListener('click', openMemory);
$('#memory-close').addEventListener('click', () => $('#memory-dialog').close());
$('#memory-refresh').addEventListener('click', refreshMemory);
$('#memory-compact').addEventListener('click', compactMemory);
$('#memory-add').addEventListener('click', addMemoryItem);
$('#new-chat').addEventListener('click', () => {
  if (state.chat) startChat(state.chat.characterId);
});
$('#settings-save').addEventListener('click', (e) => { e.preventDefault(); saveSettings(); });

inputEl.addEventListener('input', () => {
  syncSendState();
  // field-sizing: content 已能自适应高度；只在老浏览器里用 JS 兜底
  if (!window.CSS?.supports?.('field-sizing', 'content')) {
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(inputEl.scrollHeight, 220)}px`;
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
  if (e.key === 'Escape' && !drawer.hidden) { drawer.hidden = true; state.openId = null; }
});

// ---------------------------------------------------------------- 路由
/**
 * 视图切换包在 View Transition 里：列表 ↔ 对话是有方向的淡入淡出，
 * 卡片与头像之间还能变成「同一个元素长大」。
 * 关掉动效的用户直接切，不做过渡。
 */
function withViewTransition(update) {
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (!document.startViewTransition || reduce) {
    return Promise.resolve(update());
  }
  const t = document.startViewTransition(update);
  return t.finished.catch(() => {}).then(() => undefined);
}

function clearHeroNames() {
  document.querySelectorAll('.card .thumb').forEach((n) => { n.style.viewTransitionName = ''; });
  const avatar = document.querySelector('#chat-avatar');
  if (avatar) avatar.style.viewTransitionName = '';
  state.heroCardId = null;
}

async function route() {
  const chat = /^#\/chat\/(.+)$/.exec(location.hash);
  const edit = /^#\/edit\/(.+)$/.exec(location.hash);
  await withViewTransition(async () => {
    if (edit) await openEditor(decodeURIComponent(edit[1]));
    else if (chat) await showChat(decodeURIComponent(chat[1]));
    else await showList();
  });
  clearHeroNames();
}

window.addEventListener('hashchange', () => { route().catch((err) => say(err.message, true)); });
route().catch((err) => say(err.message, true));

// 编辑器按钮
$('#editor-back')?.addEventListener('click', () => {
  if (editor.dirty && !confirm('有改动没保存，确定离开？')) return;
  location.hash = '#/';
});
$('#editor-save')?.addEventListener('click', saveEditor);

// ---------------------------------------------------------------- 主题
// auto 跟随系统；light / dark 手动钉住。写在 <html style="color-scheme"> 上，
// CSS 里的 light-dark() 与原生控件（滚动条、输入框）会一起跟着变。
const THEME_KEY = 'caveduck-theme';
const THEME_LABEL = { auto: '自动', light: '亮', dark: '暗' };

function applyTheme(mode) {
  const m = ['auto', 'light', 'dark'].includes(mode) ? mode : 'auto';
  document.documentElement.style.colorScheme = m === 'auto' ? 'light dark' : m;
  const btn = $('#theme-toggle');
  if (btn) {
    btn.textContent = THEME_LABEL[m];
    btn.setAttribute('aria-label', `主题：${THEME_LABEL[m]}（点击切换）`);
  }
  try { localStorage.setItem(THEME_KEY, m); } catch { /* 隐私模式 */ }
}

$('#theme-toggle')?.addEventListener('click', () => {
  const cur = document.documentElement.style.colorScheme;
  const next = cur === 'light dark' || cur === '' ? 'light' : cur === 'light' ? 'dark' : 'auto';
  withViewTransition(() => applyTheme(next));
});

try { applyTheme(localStorage.getItem(THEME_KEY) || 'auto'); } catch { applyTheme('auto'); }
