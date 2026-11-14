// 卡库前端：列表 + 详情抽屉 + 拖拽导入 + 导出。无框架、无构建。
//
// 视图只有两处状态：items（列表数据）和当前打开的卡 id。
// 每次变更整体重绘列表（几十张卡的量级，不需要 diff）。
const $ = (sel) => document.querySelector(sel);

const state = { items: [], q: '', openId: null };

const grid = $('#grid');
const empty = $('#empty');
const drawer = $('#drawer');
const drawerBody = $('#drawer-body');
const toast = $('#toast');
const search = $('#search');
const fileInput = $('#file');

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
    throw err;
  }
  return body;
}

// ---------------------------------------------------------------- 列表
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

    const card = el('article', {
      class: 'card',
      tabindex: '0',
      onclick: () => openCard(it.id),
      onkeydown: (e) => { if (e.key === 'Enter') openCard(it.id); },
    },
    thumb,
    el('div', { class: 'meta' },
      el('div', { class: 'name', text: it.name }),
      el('div', { class: 'tags' }, (s.tags ?? []).slice(0, 3).map((t) => el('span', { class: 'tag', text: t }))),
      el('div', { class: 'stat', text: `${s.chars ?? 0} 字 · ${(s.greetingCount ?? 0) + 1} 个开场白 · ${it.chatCount ?? 0} 会话` })),
    );
    grid.append(card);
  }
}

async function loadList() {
  const qs = state.q ? `?q=${encodeURIComponent(state.q)}` : '';
  const data = await api(`/api/characters${qs}`);
  state.items = data.items ?? [];
  renderGrid();
}

// ---------------------------------------------------------------- 详情
async function openCard(id) {
  state.openId = id;
  drawer.hidden = false;
  drawerBody.replaceChildren(el('p', { class: 'dim', text: '载入中…' }));
  try {
    const d = await api(`/api/characters/${encodeURIComponent(id)}`);
    renderDetail(d);
  } catch (err) {
    drawerBody.replaceChildren(el('p', { class: 'notice warn', text: err.message }));
  }
}

function renderDetail(d) {
  const s = d.summary;
  const sections = Object.entries(s.sections).filter(([, n]) => n > 0);

  const actions = el('div', { class: 'row' },
    ...[['png', '导出 PNG'], ['charx', '导出 CHARX'], ['json', '导出 JSON']].map(([fmt, label]) =>
      el('a', {
        class: 'btn small',
        href: `/api/characters/${encodeURIComponent(d.id)}/export?format=${fmt}`,
        download: '',
        text: label,
      })),
    el('button', { class: 'btn small', text: '复制', onclick: () => duplicate(d.id) }),
    el('button', { class: 'btn small danger', text: '删除', onclick: () => removeCard(d.id, d.name) }),
  );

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
      el('span', { class: 'tag', text: `${s.chars} 字` }),
      el('span', { class: 'tag', text: `${s.greetingCount + 1} 个开场白` }),
      el('span', { class: 'tag', text: `${s.bookEntries} 条世界书` }),
      el('span', { class: 'tag', text: `${d.chatCount} 个会话` }),
      el('span', { class: 'tag', text: d.avatarUrl ? '有立绘' : '无立绘' })),
    actions,
    ...notices,
    el('div', { class: 'sections' },
      sections.map(([k, n]) => el('div', {}, el('span', { text: k }), el('span', { text: `${n} 字` })))),
    el('p', { class: 'dim', text: '聊天、状态栏、记忆面板在 M2–M4 接上来；这一版只验收卡库。' }),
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
      const warns = out.warnings?.length ? `（${out.warnings.length} 条提示）` : '';
      say(`导入成功：${out.character.name}${warns}`);
    } catch (err) {
      const issues = err.body?.issues?.length ? `：${err.body.issues.join('；')}` : '';
      say(`${f.name} 失败 —— ${err.message}${issues}`, true);
    }
  }
  await loadList();
}

// ---------------------------------------------------------------- 事件
$('#import-btn').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { importFiles(fileInput.files); fileInput.value = ''; });
$('#close').addEventListener('click', () => { drawer.hidden = true; state.openId = null; });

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

loadList().catch((err) => say(`连不上服务：${err.message}`, true));
