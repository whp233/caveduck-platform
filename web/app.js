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
  attachments: [],
  quickReplies: [],
  appSettings: {},
  activeAudio: null,
  cardGallery: null,
};

const stage = $('#stage');
const grid = $('#grid');
const emptyEl = $('#empty');
const toast = $('#toast');
const search = $('#search');
const fileInput = $('#file');
const messagesEl = $('#messages');
const inputEl = $('#input');

// ---- M19 输入与聊天体验增强状态 ----
const SEND_MODE_KEY = 'caveduck.sendMode';
const CHAT_LAYOUT_KEY = 'caveduck.chatLayout';
const DRAFT_PREFIX = 'caveduck.draft.';
const isTouchDevice = () => window.matchMedia?.('(max-width: 900px), (pointer: coarse)')?.matches ?? false;
let imeComposing = false;
let sendMode = (() => {
  try {
    const saved = localStorage.getItem(SEND_MODE_KEY);
    if (saved === 'enter' || saved === 'ctrl-enter') return saved;
  } catch { /* ignore */ }
  return isTouchDevice() ? 'ctrl-enter' : 'enter';
})();
let chatLayout = (() => {
  try {
    const saved = localStorage.getItem(CHAT_LAYOUT_KEY);
    if (saved === 'bubble' || saved === 'book') return saved;
  } catch { /* ignore */ }
  return 'bubble';
})();

function autoResizeTextarea(area, maxH = 220) {
  if (!area) return;
  if (!area.value) {
    area.style.height = '';
    return;
  }
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight, maxH)}px`;
}

function saveDraft(chatId, text) {
  if (!chatId) return;
  try {
    if (text) localStorage.setItem(`${DRAFT_PREFIX}${chatId}`, text);
    else localStorage.removeItem(`${DRAFT_PREFIX}${chatId}`);
  } catch { /* quota */ }
}

function loadDraft(chatId) {
  if (!chatId) return '';
  try { return localStorage.getItem(`${DRAFT_PREFIX}${chatId}`) || ''; } catch { return ''; }
}

function applySendModeUI() {
  const btn = $('#send-mode-toggle');
  const hint = $('#composer-hint-text');
  if (btn) btn.textContent = sendMode === 'enter' ? 'Enter 发送' : 'Ctrl+Enter 发送';
  if (hint) {
    hint.textContent = sendMode === 'enter'
      ? 'Shift + Enter 换行 · 选中按 * 或 「 包裹'
      : 'Enter 换行 · Ctrl/⌘ + Enter 发送 · 选中按 * 或 「 包裹';
  }
}

function applyChatLayoutUI() {
  document.documentElement.dataset.chatLayout = chatLayout;
  const btn = $('#chat-layout-toggle');
  if (btn) btn.textContent = chatLayout === 'bubble' ? '气泡模式' : '书页模式';
}

function updateScrollBottomBtn({ hasNew = false } = {}) {
  const btn = $('#scroll-bottom-btn');
  if (!btn) return;
  const show = !state.stickToBottom && messagesEl.scrollHeight > messagesEl.clientHeight + 120;
  btn.hidden = !show;
  if (!show) {
    btn.classList.remove('has-new');
    btn.textContent = '↓ 回到底部';
  } else if (hasNew) {
    btn.classList.add('has-new');
    btn.textContent = '↓ 新回复';
  }
}

function mountThinkingStatus(label = '正在整理记忆与上下文…') {
  let box = $('#thinking');
  if (!box) {
    box = el('div', { class: 'thinking-status', id: 'thinking' },
      el('span', { class: 'thinking-dots', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
      el('span', { class: 'thinking-label', text: label }));
    messagesEl.append(box);
  } else {
    const lbl = box.querySelector('.thinking-label');
    if (lbl) lbl.textContent = label;
  }
  return box;
}

function setThinkingStatus(label) {
  const box = $('#thinking');
  const lbl = box?.querySelector('.thinking-label');
  if (lbl) lbl.textContent = label;
}

function removeThinkingStatus() {
  $('#thinking')?.remove();
}

/**
 * 流式增量 Markdown 渲染器（rAF 节流）：
 * 实时隐藏末尾正在输出的 ```state ... JSON 块与 [mood:...] 标签，
 * 让玩家在流式过程中直接看到最终排版，消除结束瞬间整屏突变。
 */
function createStreamRenderer(bubbleEl, onAfterPaint = null) {
  let pendingText = null;
  let rafId = 0;

  const paint = (rawText) => {
    let working = String(rawText ?? '');
    let updatingState = false;
    // 识别并折叠末尾正在吐的 ```state 块（无论是否已闭合）
    const stateStart = working.search(/```(?:state|json)/i);
    if (stateStart >= 0) {
      working = working.slice(0, stateStart).trimEnd();
      updatingState = true;
    }
    working = working.replace(/\[(?:mood|expr|expression|表情)\s*[:：]\s*[^\]]+\]/gi, '').trimEnd();
    const cleaned = applyDisplayRegex(working, 'char');
    bubbleEl.classList.add('md-body');
    bubbleEl.innerHTML = renderMarkdownHtml(cleaned);
    wrapDialogue(bubbleEl);
    if (updatingState) {
      bubbleEl.append(el('div', { class: 'stream-state-pill', text: '正在更新角色状态…' }));
    }
    if (onAfterPaint) onAfterPaint();
  };

  return {
    update(rawText) {
      pendingText = rawText;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (pendingText !== null) {
          const snap = pendingText;
          pendingText = null;
          paint(snap);
        }
      });
    },
    flush() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingText !== null) {
        const snap = pendingText;
        pendingText = null;
        paint(snap);
      }
    },
  };
}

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

// Caveduck StoredImage 式按需视频生命周期：仅在视口附近（rootMargin: 50px, threshold: 0.1）播，离屏暂停
const coverVideoObserver = typeof IntersectionObserver !== 'undefined'
  ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const video = entry.target;
      if (!(video instanceof HTMLVideoElement)) continue;
      if (entry.isIntersecting) {
        if (!video.getAttribute('src') && video.dataset.lazySrc) {
          video.src = video.dataset.lazySrc;
        }
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    }
  }, { rootMargin: '50px', threshold: 0.1 })
  : null;

function observeVideoPlayback(video, src) {
  if (!(video instanceof HTMLVideoElement) || !src) return video;
  if (coverVideoObserver) {
    video.dataset.lazySrc = src;
    video.src = src;
    coverVideoObserver.observe(video);
  } else {
    video.src = src;
  }
  return video;
}

/**
 * Caveduck 式封面：一张逻辑图 = 视频 + 海报 + 静态图。
 * playVideo=true 时优先 <video autoplay muted loop playsinline poster>，
 * 否则用海报/静态图；都没有返回 null，由调用方兜底。
 */
function coverNode(media, { className = '', alt = '', playVideo = false, fallbackUrl = '' } = {}) {
  const cover = media?.cover ?? null;
  const posterUrl = cover?.poster?.url || cover?.large?.url || cover?.standard?.url || cover?.static?.url || fallbackUrl || '';
  const videoUrl = cover?.video?.url || '';
  if (playVideo && videoUrl) {
    const video = el('video', {
      class: className || null,
      poster: posterUrl || null,
      autoplay: 'autoplay',
      loop: 'loop',
      muted: 'muted',
      playsinline: 'playsinline',
      preload: 'metadata',
    });
    video.muted = true;          // Chrome 只对静音视频放行自动播放
    video.autoplay = true;
    return observeVideoPlayback(video, videoUrl);
  }
  if (posterUrl) return el('img', { class: className || null, src: posterUrl, alt, loading: 'lazy' });
  return null;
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

/** 清洗外部角色卡自带的状态栏 HTML，阻断脚本与事件属性 XSS。 */
const WIDGET_BLOCKED_TAGS = new Set([
  'SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'APPLET', 'LINK', 'META', 'BASE', 'STYLE', 'FORM', 'TEMPLATE',
]);
const DANGEROUS_URL_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;

function sanitizeWidgetHtml(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  const walk = (root) => {
    for (const node of [...root.childNodes]) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (WIDGET_BLOCKED_TAGS.has(node.tagName)) {
          node.remove();
          continue;
        }
        for (const attr of [...node.attributes]) {
          const name = attr.name.toLowerCase();
          const val = attr.value;
          if (name.startsWith('on') || name === 'srcdoc') {
            node.removeAttribute(attr.name);
            continue;
          }
          if (['href', 'src', 'xlink:href', 'action', 'formaction'].includes(name) && DANGEROUS_URL_RE.test(val)) {
            node.removeAttribute(attr.name);
            continue;
          }
          if (name === 'style' && /(?:expression\s*\(|javascript:|@import|behavior\s*:)/i.test(val)) {
            node.removeAttribute(attr.name);
          }
        }
        walk(node);
      }
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

/** 状态栏渲染：插入的变量值一律转义，并对外部模板做 XSS 清洗。 */
function renderWidgetHtml(widget, values = {}) {
  if (!widget?.template) return '';
  const labels = widget.labels ?? {};
  const interpolated = widget.template.replace(/\{\{([A-Za-z_0-9]+)\}\}/g, (_full, key) => {
    if (key.startsWith('txt_')) {
      const label = labels[key] ?? widget.entryLabels?.[key];
      return label == null ? '' : escapeHtml(label);
    }
    const v = values[key];
    return v == null ? '' : escapeHtml(v);
  });
  return sanitizeWidgetHtml(interpolated);
}

/** 在展示层套用 display / both 正则规则（不改动已落库的原文）。 */
function applyDisplayRegex(text, scope = 'all') {
  let out = String(text ?? '');
  const rules = state.chat?.displayRegexRules;
  if (!out || !Array.isArray(rules) || !rules.length) return out;
  for (const r of rules) {
    if (!r?.enabled || !r.find) continue;
    const scopes = Array.isArray(r.scopes) && r.scopes.length ? r.scopes : ['all'];
    if (scope !== 'all' && !scopes.includes('all') && !scopes.includes(scope)) continue;
    try {
      const re = new RegExp(r.find, r.flags || 'g');
      if ((Array.isArray(r.trim) && r.trim.length) || /\{\{match\}\}/i.test(r.replace ?? '')) {
        out = out.replace(re, (match, ...args) => {
          const hasGroups = args.length >= 3 && typeof args.at(-1) === 'object' && args.at(-1) !== null;
          const captures = args.slice(0, Math.max(0, args.length - (hasGroups ? 3 : 2)));
          const strip = (v) => (r.trim ?? []).reduce((acc, t) => (t ? acc.split(t).join('') : acc), String(v ?? ''));
          const cm = strip(match);
          const cc = captures.map(strip);
          return String(r.replace ?? '')
            .replace(/\{\{match\}\}/gi, cm)
            .replace(/\$(\$|&|\d{1,2})/g, (full, tok) => (tok === '$' ? '$' : tok === '&' ? cm : (cc[Number(tok) - 1] ?? full)));
        });
      } else {
        out = out.replace(re, r.replace ?? '');
      }
    } catch { /* 非法正则忽略 */ }
  }
  return out;
}

/** 把结构化规则格式化回设置文本框（默认参数保持干净 `find => replace`）。 */
function formatRegexLine(r) {
  if (!r?.find) return '';
  const applyTo = r.applyTo || 'both';
  const scopes = Array.isArray(r.scopes) && r.scopes.length ? r.scopes : ['all'];
  const flags = r.flags || 'g';
  const nonDefaultPhase = applyTo !== 'both';
  const nonDefaultScopes = !(scopes.length === 1 && scopes[0] === 'all');
  const nonDefaultFlags = [...flags].sort().join('') !== 'g';
  if (!nonDefaultPhase && !nonDefaultScopes && !nonDefaultFlags) return `${r.find} => ${r.replace ?? ''}`;
  const parts = [];
  if (nonDefaultPhase) parts.push(applyTo);
  if (nonDefaultScopes) parts.push(scopes.join(','));
  const left = parts.join('|');
  const head = nonDefaultFlags ? `${left}/${flags}` : left;
  return `[${head}] ${r.find} => ${r.replace ?? ''}`;
}

/** 轻量安全 Markdown + RP 对白/动作渲染（先转义 HTML，零外部依赖）。 */
function renderInlineMarkdown(raw) {
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000${idx}\u0000`;
  };
  let s = escapeHtml(raw);
  s = s.replace(/!\[([^\]]*)\]\((\/assets\/[a-zA-Z0-9_./-]+)\)/g, (_, alt, url) => stash(`<img src="${url}" alt="${alt}" style="max-width:300px;border-radius:8px;margin-top:6px">`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${code}</code>`));
  s = s.replace(/\*\*\*([^\n*]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^\n*]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<!\*)\*([^\n*]+?)\*(?!\*)/g, '<em>$1</em>');
  s = s.replace(/(「[^」\n]+」|『[^』\n]+』)/g, '<span class="rp-dialogue">$1</span>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => tokens[Number(i)] ?? '');
}

function renderMarkdownHtml(text) {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  if (!src) return '<p>（空）</p>';
  const blocks = [];
  const codeRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;
  const pushProse = (chunk) => {
    const parts = chunk.split(/\n{2,}/);
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (/^[-*_]{3,}$/.test(trimmed)) {
        blocks.push('<hr>');
      } else if (trimmed.split('\n').every((l) => l.trim().startsWith('>'))) {
        const inner = trimmed.split('\n').map((l) => renderInlineMarkdown(l.replace(/^\s*>\s?/, ''))).join('<br>');
        blocks.push(`<blockquote>${inner}</blockquote>`);
      } else {
        blocks.push(`<p>${renderInlineMarkdown(trimmed)}</p>`);
      }
    }
  };
  while ((m = codeRe.exec(src))) {
    if (m.index > last) pushProse(src.slice(last, m.index));
    blocks.push(`<pre><code>${escapeHtml(m[2].replace(/\n$/, ''))}</code></pre>`);
    last = m.index + m[0].length;
  }
  if (last < src.length) pushProse(src.slice(last));
  return blocks.length ? blocks.join('') : '<p>（空）</p>';
}

/** 统一风格的异步确认弹窗，替代浏览器原生 confirm()。 */
function askConfirm(message, { title = '确认操作', okText = '确定', danger = false } = {}) {
  const dlg = $('#confirm-dialog');
  if (!dlg) return Promise.resolve(window.confirm(message));
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  const okBtn = $('#confirm-ok');
  const cancelBtn = $('#confirm-cancel');
  const closeBtn = $('#confirm-close');
  okBtn.textContent = okText;
  okBtn.className = danger ? 'btn danger' : 'btn primary';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      closeBtn.onclick = null;
      dlg.oncancel = null;
      if (dlg.open) dlg.close();
      resolve(val);
    };
    okBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    closeBtn.onclick = () => finish(false);
    dlg.oncancel = (e) => { e.preventDefault(); finish(false); };
    dlg.showModal();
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
  chats: $('#view-chats'),
  card: $('#view-card'),
  chat: $('#view-chat'),
  editor: $('#view-editor'),
  pull: $('#view-pull'),
};

function showView(name, title) {
  for (const [k, node] of Object.entries(views)) if (node) node.hidden = k !== name;
  $('#nav-home')?.setAttribute('aria-current', name === 'home' ? 'page' : 'false');
  $('#nav-chats')?.setAttribute('aria-current', name === 'chats' ? 'page' : 'false');
  $('#nav-pull')?.setAttribute('aria-current', name === 'pull' ? 'page' : 'false');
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
  const avatarOf = (id) => state.items.find((i) => i.id === id)?.avatarUrl ?? '';
  const [first, ...rest] = items;
  const heroName = nameOf(first.characterId);
  const heroAvatar = avatarOf(first.characterId);
  const hero = el('button', {
    class: 'recent-hero',
    type: 'button',
    onclick: () => { location.hash = `#/chat/${encodeURIComponent(first.id)}`; },
  },
  heroAvatar
    ? el('img', { class: 'recent-hero-img', src: heroAvatar, alt: '' })
    : el('span', { class: 'recent-hero-img recent-hero-ph', text: heroName.slice(0, 1) }),
  el('span', { class: 'recent-hero-shade' }),
  el('span', { class: 'recent-hero-copy' },
    el('small', { text: '接着上次 · 最近更新' }),
    el('strong', { text: heroName }),
    el('span', { text: `${first.title || '未命名会话'}${first.messageCount ? ` · ${first.messageCount} 条` : ''}${first.lastMessageAt ? ` · ${fmtDay(first.lastMessageAt)}` : ''}` })),
  el('span', { class: 'recent-hero-cta', text: '继续阅读 →' }));

  const rows = rest.map((c) => {
    const name = nameOf(c.characterId);
    const avatar = avatarOf(c.characterId);
    return el('button', {
      class: 'recent-row',
      type: 'button',
      onclick: () => { location.hash = `#/chat/${encodeURIComponent(c.id)}`; },
    },
    avatar
      ? el('img', { class: 'recent-row-ava', src: avatar, alt: '' })
      : el('span', { class: 'recent-row-ava recent-row-ph', text: name.slice(0, 1) }),
    el('span', { class: 'recent-row-copy' },
      el('b', { text: name }),
      el('small', { text: c.title || '未命名会话' })),
    el('span', { class: 'recent-row-meta', text: `${c.messageCount} 条${c.lastMessageAt ? ` · ${fmtDay(c.lastMessageAt)}` : ''}` }),
    el('span', { class: 'recent-row-go', 'aria-hidden': 'true', text: '›' }));
  });
  list.replaceChildren(hero, ...rows);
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

function preloadAdjacentGalleryItems(items = [], index = 0, preloadsRef = []) {
  preloadsRef.length = 0;
  if (!Array.isArray(items) || items.length <= 1) return;
  const unlockedIdx = items.map((it, i) => ((!it.locked && !it.restricted) ? i : -1)).filter((i) => i >= 0);
  const pos = unlockedIdx.indexOf(index);
  if (unlockedIdx.length <= 1 || pos < 0) return;
  const targets = [
    unlockedIdx[(pos - 1 + unlockedIdx.length) % unlockedIdx.length],
    unlockedIdx[(pos + 1) % unlockedIdx.length],
  ];
  for (const idx of [...new Set(targets)]) {
    if (idx === index) continue;
    const it = items[idx];
    const url = it?.largeUrl || it?.fullUrl || it?.posterUrl || '';
    if (!url || it?.videoUrl) continue;
    const img = new Image();
    if (it.srcset) img.srcset = it.srcset;
    img.src = url;
    preloadsRef.push(img);
  }
}

function galleryItemPreviewUrl(it = {}) {
  return it.thumbUrl || it.posterUrl || it.fullUrl || it.largeUrl || it.videoUrl || '';
}

function galleryItemLightboxEntry(it = {}) {
  return {
    src: it.largeUrl || it.fullUrl || it.posterUrl || it.thumbUrl || '',
    videoUrl: it.videoUrl || '',
    poster: it.posterUrl || it.thumbUrl || '',
    srcset: it.srcset || '',
    caption: it.caption || '',
  };
}

function openAlbumModal(d) {
  const dlg = $('#album-dialog');
  const gridEl = $('#album-grid');
  const filtersEl = $('#album-filters');
  const titleEl = $('#album-dialog-title');
  const items = state.cardGallery?.items ?? [];
  if (!dlg || !gridEl || !items.length) return;
  if (titleEl) titleEl.textContent = `${d.name || '角色'} · 全部媒体 (${items.length})`;

  let filter = 'all';
  const cats = [
    { key: 'all', label: `全部 (${items.length})` },
    ...(items.some((x) => x.kind === 'expression') ? [{ key: 'expression', label: `表情 (${items.filter((x) => x.kind === 'expression').length})` }] : []),
    ...(items.some((x) => x.kind === 'scene' || x.kind === 'snapshot') ? [{ key: 'scene', label: '场景/快照' }] : []),
    ...(items.some((x) => x.locked || x.restricted) ? [{ key: 'locked', label: `未解锁 (${items.filter((x) => x.locked || x.restricted).length})` }] : []),
  ];

  const paintGrid = () => {
    const filtered = items.filter((it) => {
      if (filter === 'all') return true;
      if (filter === 'locked') return it.locked || it.restricted;
      if (filter === 'scene') return it.kind === 'scene' || it.kind === 'snapshot' || it.kind === 'inline' || it.kind === 'prologue';
      return it.kind === filter;
    });
    gridEl.replaceChildren(...filtered.map((it) => {
      const locked = !!(it.locked || it.restricted);
      const thumbUrl = galleryItemPreviewUrl(it);
      const btn = el('button', {
        type: 'button',
        class: `album-grid-item${locked ? ' is-locked' : ''}${state.cardGallery?.index === it.index ? ' active' : ''}`,
        title: it.caption || '',
        onclick: () => {
          if (locked) {
            say(it.restricted ? '该图片在原站设为隐藏/受限' : `该图片需在原站解锁${it.cost ? `（${it.cost} 羽毛）` : ''}`);
            return;
          }
          state.cardGallery.select(it.index);
          const unlocked = items.filter((x) => !x.locked && !x.restricted);
          const uIdx = unlocked.findIndex((x) => x.index === it.index);
          dlg.close();
          openLightbox({
            items: unlocked.map(galleryItemLightboxEntry),
            index: Math.max(0, uIdx),
          });
        },
      },
      thumbUrl ? el('img', { src: thumbUrl, alt: it.caption || '', loading: 'lazy' }) : null,
      it.videoUrl ? el('span', { class: 'album-tag', text: 'MP4' }) : null,
      locked ? el('span', { class: 'album-lock-badge', text: '🔒' }) : null,
      it.caption ? el('span', { class: 'album-grid-cap', text: it.caption }) : null);
      return btn;
    }));
  };

  if (filtersEl) {
    const renderFilters = () => {
      filtersEl.replaceChildren(...cats.map((c) => el('button', {
        type: 'button',
        class: 'chip',
        'aria-pressed': filter === c.key ? 'true' : 'false',
        text: c.label,
        onclick: () => { filter = c.key; renderFilters(); paintGrid(); },
      })));
    };
    renderFilters();
  }
  paintGrid();
  if (!dlg.open) dlg.showModal();
}
$('#album-dialog-close')?.addEventListener('click', () => $('#album-dialog')?.close());
$('#album-dialog')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

function renderCardPortraitCarousel(d) {
  const portrait = $('#card-portrait');
  const stripEl = $('#card-album-strip');
  if (!portrait) return;

  const fallbackItems = (() => {
    const c = d.media?.cover ?? null;
    const poster = c?.poster?.url || c?.large?.url || c?.standard?.url || c?.static?.url || d.avatarUrl || '';
    const video = c?.video?.url || '';
    if (!poster && !video) return [];
    return [{
      index: 0,
      kind: 'cover',
      caption: d.name || '角色封面',
      videoUrl: video,
      posterUrl: poster,
      fullUrl: poster,
      largeUrl: c?.enlargement?.url || c?.large?.url || poster,
      thumbUrl: c?.thumb?.url || poster,
      locked: false,
      restricted: false,
    }];
  })();

  const items = Array.isArray(d.gallery) && d.gallery.length ? d.gallery : fallbackItems;
  const unlockedIndices = items.map((it, idx) => ((!it.locked && !it.restricted) ? idx : -1)).filter((i) => i >= 0);

  if (!items.length) {
    state.cardGallery = null;
    portrait.classList.remove('is-contain');
    portrait.replaceChildren(document.createTextNode((d.name || '?').slice(0, 1)));
    if (stripEl) { stripEl.hidden = true; stripEl.replaceChildren(); }
    return;
  }

  const galleryState = {
    items,
    index: unlockedIndices[0] ?? 0,
    contain: false,
    preloads: [],
    select: null,
  };
  state.cardGallery = galleryState;

  const stepUnlocked = (delta) => {
    if (unlockedIndices.length <= 1) return;
    const pos = unlockedIndices.indexOf(galleryState.index);
    const base = pos >= 0 ? pos : 0;
    const nextIdx = unlockedIndices[(base + delta + unlockedIndices.length) % unlockedIndices.length];
    select(nextIdx);
  };

  const renderStage = () => {
    const cur = items[galleryState.index] ?? items[0];
    portrait.classList.toggle('is-contain', galleryState.contain);
    portrait.replaceChildren();

    let mediaNode = null;
    if (cur.videoUrl && !cur.locked && !cur.restricted) {
      const video = el('video', {
        class: 'portrait-media',
        poster: cur.posterUrl || cur.thumbUrl || null,
        autoplay: 'autoplay',
        loop: 'loop',
        muted: 'muted',
        playsinline: 'playsinline',
        preload: 'metadata',
      });
      video.muted = true;
      video.autoplay = true;
      mediaNode = observeVideoPlayback(video, cur.videoUrl);
    } else {
      const src = cur.fullUrl || cur.posterUrl || cur.thumbUrl || '';
      const img = el('img', {
        class: 'portrait-media',
        src,
        srcset: cur.srcset || null,
        alt: cur.caption || d.name || '',
        loading: 'eager',
      });
      img.addEventListener('error', () => {
        if (cur.posterUrl && img.src !== cur.posterUrl) { img.removeAttribute('srcset'); img.src = cur.posterUrl; return; }
        if (items.length === 1) portrait.textContent = (d.name || '?').slice(0, 1);
      });
      mediaNode = img;
    }

    // 原站同款交互：点击主图切换 object-cover / object-contain（不裁头），右上角点放大镜开灯箱
    mediaNode.addEventListener('click', () => {
      galleryState.contain = !galleryState.contain;
      portrait.classList.toggle('is-contain', galleryState.contain);
    });
    portrait.append(mediaNode);

    const badges = el('div', { class: 'portrait-badges' },
      cur.nsfw ? el('span', { class: 'portrait-badge warn', text: 'NSFW' }) : null,
      cur.videoUrl ? el('span', { class: 'portrait-badge', text: 'MP4' }) : null,
      cur.caption && cur.kind !== 'cover' ? el('span', { class: 'portrait-badge soft', text: cur.caption }) : null,
    );
    if (badges.childNodes.length) portrait.append(badges);

    portrait.append(el('button', {
      type: 'button',
      class: 'portrait-zoom',
      title: '查看大图（支持键盘/滑动切换）',
      'aria-label': '查看大图',
      onclick: (ev) => {
        ev.stopPropagation();
        const unlocked = items.filter((x) => !x.locked && !x.restricted);
        const uIdx = Math.max(0, unlocked.findIndex((x) => x.index === cur.index));
        openLightbox({ items: unlocked.map(galleryItemLightboxEntry), index: uIdx });
      },
    }, '⤢'));

    if (unlockedIndices.length > 1) {
      portrait.append(
        el('button', {
          type: 'button',
          class: 'portrait-nav prev',
          'aria-label': '上一张立绘',
          onclick: (ev) => { ev.stopPropagation(); stepUnlocked(-1); },
        }, '‹'),
        el('button', {
          type: 'button',
          class: 'portrait-nav next',
          'aria-label': '下一张立绘',
          onclick: (ev) => { ev.stopPropagation(); stepUnlocked(1); },
        }, '›'),
        el('div', {
          class: 'portrait-count',
          text: `${Math.max(1, unlockedIndices.indexOf(cur.index) + 1)} / ${unlockedIndices.length}`,
        }),
      );
    }

    preloadAdjacentGalleryItems(items, galleryState.index, galleryState.preloads);
  };

  const renderStrip = () => {
    if (!stripEl) return;
    if (items.length <= 1) {
      stripEl.hidden = true;
      stripEl.replaceChildren();
      return;
    }
    stripEl.hidden = false;
    const STRIP_MAX = 60;
    const shown = items.slice(0, STRIP_MAX);
    const overflow = Math.max(0, items.length - STRIP_MAX);
    const nodes = shown.map((it) => {
      const locked = !!(it.locked || it.restricted);
      const isActive = it.index === galleryState.index;
      const thumbUrl = galleryItemPreviewUrl(it);
      return el('button', {
        type: 'button',
        class: `album-thumb${isActive ? ' active' : ''}${locked ? ' is-locked' : ''}`,
        dataset: { idx: String(it.index) },
        title: it.caption || '',
        'aria-label': it.caption || `第 ${it.index + 1} 张`,
        onclick: () => {
          if (locked) {
            say(it.restricted ? '该图片在原站设为隐藏/受限' : `该图片需在原站解锁${it.cost ? `（${it.cost} 羽毛）` : ''}`);
            return;
          }
          select(it.index);
        },
      },
      thumbUrl ? el('img', { src: thumbUrl, alt: it.caption || '', loading: 'lazy' }) : null,
      it.videoUrl ? el('span', { class: 'album-thumb-video', text: '▶' }) : null,
      locked ? el('span', { class: 'album-thumb-lock', text: '🔒' }) : null);
    });

    if (overflow > 0 || items.length > 8) {
      nodes.push(el('button', {
        type: 'button',
        class: 'album-thumb album-more',
        title: '查看全部相册',
        onclick: () => openAlbumModal(d),
      }, overflow > 0 ? `+${overflow}\n查看全部` : `全部\n${items.length} 张`));
    }
    stripEl.replaceChildren(...nodes);
    const activeBtn = stripEl.querySelector(`.album-thumb[data-idx="${galleryState.index}"]`);
    activeBtn?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  };

  function select(idx) {
    if (idx < 0 || idx >= items.length) return;
    galleryState.index = idx;
    renderStage();
    renderStrip();
  }
  galleryState.select = select;

  // 缩略图条支持鼠标滚轮横向滚动（贴近 Swiper mousewheel 体验）
  if (stripEl && !stripEl.dataset.wheelBound) {
    stripEl.dataset.wheelBound = '1';
    stripEl.addEventListener('wheel', (ev) => {
      if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX) && stripEl.scrollWidth > stripEl.clientWidth) {
        ev.preventDefault();
        stripEl.scrollLeft += ev.deltaY;
      }
    }, { passive: false });
  }

  // 主图区域绑一次键盘左右键与 50px 指针滑动切换
  if (!portrait.dataset.swipeBound) {
    portrait.dataset.swipeBound = '1';
    let startX = null;
    portrait.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('button')) return;
      startX = ev.clientX;
    });
    portrait.addEventListener('pointerup', (ev) => {
      if (startX === null) return;
      const dx = startX - ev.clientX;
      startX = null;
      if (Math.abs(dx) > 50 && state.cardGallery === galleryState) {
        stepUnlocked(dx > 0 ? 1 : -1);
      }
    });
    portrait.addEventListener('pointercancel', () => { startX = null; });
    portrait.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); stepUnlocked(-1); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); stepUnlocked(1); }
    });
  }

  renderStage();
  renderStrip();
}

function renderCard(d, sessions, editorPayload) {
  const s = d.summary ?? {};

  // 立绘轮播：优先播动态封面/完整相册（含视频按需播放、左右切图、缩略图条、点击不裁头切换）
  renderCardPortraitCarousel(d);

  $('#card-eyebrow').textContent = s.spec ? `角色卡 · ${s.spec}${d.worldId ? ' · 已绑世界' : ''}` : '角色卡';
  $('#card-name').textContent = d.name;
  $('#card-tags').replaceChildren(
    ...[...(s.tags ?? []), ...(s.creator ? [`by ${s.creator}`] : [])]
      .slice(0, 8).map((t) => el('span', { class: 'chip', text: t })),
  );

  // 原站正文是 HTML 富文本（带背景图/边框/插图），有就清洗后渲染，复刻原站观感
  const richHtml = String(d.sourceHtml?.user_desc || d.sourceHtml?.desc || '');
  const excerptEl = $('#card-excerpt');
  if (richHtml) {
    excerptEl.classList.add('rich-html');
    excerptEl.innerHTML = sanitizeWidgetHtml(richHtml);
  } else {
    excerptEl.classList.remove('rich-html');
    excerptEl.textContent = s.excerpt || '（这张卡没有写 description）';
  }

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

  // 来源溯源 + 校验提示
  const notices = $('#card-notices');
  notices.replaceChildren();
  const cdUuid = d.card?.data?.extensions?.caveduck?.uuid;
  const edWorkId = d.card?.data?.extensions?.eden?.workId;
  if (cdUuid || edWorkId) {
    const srcLabel = cdUuid ? `来自 Caveduck（${cdUuid}）` : `来自 EdenChat（${edWorkId}）`;
    const targetParam = cdUuid ? `caveduck:${cdUuid}` : `eden:${edWorkId}`;
    notices.append(el('div', { class: 'notice warn row', style: 'justify-content:space-between' },
      el('span', { text: `${srcLabel}${d.card?.data?.extensions?.caveduck?.world_scenario_uuid ? ' · 含独立世界场景，可用个人 debug 会话补全' : ''}` }),
      el('a', {
        class: 'btn tiny',
        href: `#/pull?target=${encodeURIComponent(targetParam)}`,
        text: '去拉卡台重拉 / 补全',
      })));
  }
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
  const chatImportBtn = $('#card-import-chat');
  const chatFileIn = $('#card-chat-file');
  if (chatImportBtn && chatFileIn) {
    chatImportBtn.onclick = () => chatFileIn.click();
    chatFileIn.onchange = async () => {
      const f = chatFileIn.files?.[0];
      chatFileIn.value = '';
      if (f) await importChatFile(d.id, f);
    };
  }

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
  if (!await askConfirm(`删除「${name}」？它的会话和消息会一起删掉。`, { title: '删除角色卡', okText: '删除', danger: true })) return;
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
async function importChatFile(characterId, file) {
  if (!characterId || !file) return;
  try {
    say(`导入聊天记录 ${file.name} …`);
    const text = await file.text();
    const title = file.name.replace(/\.(jsonl|ndjson|txt)$/i, '').slice(0, 40) || '导入的聊天';
    const out = await api('/api/chats/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterId, title, data: text }),
    });
    say(`已导入 ${out.imported} 条消息`);
    if (out.chat?.id) location.hash = `#/chat/${encodeURIComponent(out.chat.id)}`;
  } catch (err) {
    say(`导入聊天记录失败：${err.message}`, true);
  }
}

async function importFiles(files) {
  const list = [...files];
  if (!list.length) return;
  let importedCards = false;
  for (const f of list) {
    if (/\.(jsonl|ndjson)$/i.test(f.name)) {
      const targetCharId = state.openId ?? state.chat?.characterId ?? (state.items.length === 1 ? state.items[0].id : null);
      if (!targetCharId) {
        say(`请先打开一个角色页，再拖入聊天记录 ${f.name}`, true);
        continue;
      }
      await importChatFile(targetCharId, f);
      continue;
    }
    try {
      say(`导入 ${f.name} …`);
      const out = await api(`/api/characters/import?filename=${encodeURIComponent(f.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: f,
      });
      importedCards = true;
      say(`导入成功：${out.character.name}${out.warnings?.length ? `（${out.warnings.length} 条提示）` : ''}`);
    } catch (err) {
      const issues = err.body?.issues?.length ? `：${err.body.issues.join('；')}` : '';
      say(`${f.name} 失败 —— ${err.message}${issues}`, true);
    }
  }
  if (importedCards) await loadList();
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
    showView('chat', chat.isGroup ? (chat.title || '群聊') : (chat.characterName || '对话'));
    $('#chat-character').textContent = chat.isGroup ? `${chat.title || '群聊'} (${chat.members?.length ?? 0}人)` : chat.characterName;
    paintAvatar(chat);
    renderGroupBar(chat);
    updateSpriteFromMessages(chat);
    await refreshQuickRepliesBar();
    renderMessages(chat.messages ?? []);
    paintWidget(chat.state);
    updateMeta(chat);
    inputEl.value = loadDraft(chatId);
    autoResizeTextarea(inputEl);
    syncSendState();
    updateScrollBottomBtn();
    if (!window.matchMedia('(max-width: 900px)').matches) inputEl.focus();
  } catch (err) {
    messagesEl.replaceChildren(el('p', { class: 'notice', text: err.message }));
  }
}

function updateSpriteBadge(mood = '', url = null) {
  const wrap = $('#chat-sprite-wrap');
  const img = $('#chat-sprite-img');
  const label = $('#chat-sprite-label');
  if (!wrap || !img || !label) return;
  const resolved = url || (mood && state.chat?.expressions?.[mood]) || state.chat?.expressions?.neutral || '';
  if (!resolved) { wrap.hidden = true; return; }
  img.src = resolved;
  label.textContent = mood || 'neutral';
  wrap.hidden = false;
}

function updateSpriteFromMessages(chat) {
  const lastAst = [...(chat?.messages ?? [])].reverse().find((m) => m.role === 'assistant');
  const mood = lastAst?.meta?.mood || '';
  const url = mood ? chat?.expressions?.[mood] : null;
  updateSpriteBadge(mood, url);
}

function renderGroupBar(chat) {
  const bar = $('#group-bar');
  const editBtn = $('#chat-group-edit');
  if (!bar) return;
  const isGroup = !!chat?.isGroup;
  bar.hidden = !isGroup;
  if (editBtn) editBtn.hidden = !isGroup;
  if (!isGroup) return;

  const modeSel = $('#group-mode-sel');
  if (modeSel) modeSel.value = chat.groupMode ?? 'natural';

  const box = $('#group-member-chips');
  if (!box) return;
  box.replaceChildren(...(chat.members ?? []).map((m) => {
    const speakBtn = el('button', {
      type: 'button',
      class: 'chip',
      title: '点一下直接让这位角色在下一轮发言',
      text: m.name,
      onclick: () => triggerGroupTurn(m.characterId),
    });
    const muteBtn = el('button', {
      type: 'button',
      class: 'group-member-mute',
      title: m.muted ? '取消静音' : '静音此角色',
      text: m.muted ? '🔇' : '🔊',
      onclick: () => toggleMemberMute(m.characterId, !m.muted),
    });
    return el('span', { class: 'group-member-chip', dataset: { muted: m.muted ? '1' : '0' } }, speakBtn, muteBtn);
  }));
}

async function toggleMemberMute(characterId, muted) {
  if (!state.chatId) return;
  try {
    state.chat = await api(`/api/chats/${encodeURIComponent(state.chatId)}/members/${encodeURIComponent(characterId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ muted }),
    });
    renderGroupBar(state.chat);
    say(muted ? '已静音成员' : '已取消静音');
  } catch (err) { say(err.message, true); }
}

async function triggerGroupTurn(speakerId = null) {
  if (!state.chatId || state.streaming) return;
  setStreaming(true);
  let turn = null;
  let text = '';
  let failed = null;
  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/turn`, { speakerId }, (type, ev) => {
      if (type === 'turn_start') {
        if (turn) { turn = null; text = ''; }
        turn = mountAssistantTurn(ev.speakerName);
      } else if (type === 'prompt') {
        renderPromptReport(ev.report);
      } else if (type === 'reasoning') {
        if (!turn) turn = mountAssistantTurn();
        appendReasoning(turn, ev.text);
        scrollToBottom();
      } else if (type === 'delta') {
        if (!turn) turn = mountAssistantTurn();
        text += ev.text;
        turn.bubble.textContent = text;
        scrollToBottom();
      } else if (type === 'mood') {
        updateSpriteBadge(ev.mood, ev.url);
      } else if (type === 'error') {
        failed = ev.message;
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    setStreaming(false);
    if (failed) say(failed, true);
    await refreshChat();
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
  const total = chat?.totalMessages ?? chat?.messages?.length ?? 0;
  if (total) bits.push(`${total} 条消息`);
  if (chat?.memory?.summaryChars) bits.push(`摘要 ${chat.memory.summaryChars} 字`);
  bits.push(chat?.title ?? '新会话');
  $('#chat-meta').textContent = bits.join(' · ');
}

let activeSpeechBtn = null;
function stopSpeech() {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  if (state.activeAudio) {
    try { state.activeAudio.pause(); state.activeAudio.currentTime = 0; } catch { /* ignore */ }
    state.activeAudio = null;
  }
  if (activeSpeechBtn) activeSpeechBtn.textContent = '朗读';
  activeSpeechBtn = null;
}

async function speakText(text, btn, characterId = null) {
  const wasSame = activeSpeechBtn === btn && btn?.textContent === '停止';
  stopSpeech();
  if (wasSame) return;
  const clean = String(text ?? '').trim();
  if (!clean) return;
  activeSpeechBtn = btn;
  if (btn) btn.textContent = '停止';

  const ttsProv = state.chat?.tts?.provider || state.appSettings?.ttsProvider || 'browser';
  if (ttsProv !== 'browser') {
    try {
      const res = await fetch('/api/tts/speak', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: clean,
          characterId: characterId || state.chat?.characterId,
          chatId: state.chatId,
        }),
      });
      if (!res.ok) throw new Error('TTS 请求失败');
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const info = await res.json();
        return speakViaBrowser(info.text || clean, btn, info);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      state.activeAudio = audio;
      audio.onended = () => { URL.revokeObjectURL(url); stopSpeech(); };
      audio.onerror = () => { URL.revokeObjectURL(url); stopSpeech(); };
      await audio.play();
      return;
    } catch (err) {
      say(`TTS 服务出错，退回浏览器朗读：${err.message}`, true);
    }
  }
  speakViaBrowser(clean, btn);
}

function speakViaBrowser(text, btn, opts = {}) {
  if (!('speechSynthesis' in window)) { say('当前浏览器不支持朗读', true); stopSpeech(); return; }
  const synth = window.speechSynthesis;
  const utt = new SpeechSynthesisUtterance(String(text ?? '').trim());
  utt.lang = opts.lang || (/[\u4e00-\u9fff]/.test(utt.text) ? 'zh-CN' : 'en-US');
  if (opts.speed) utt.rate = opts.speed;
  if (opts.pitch) utt.pitch = opts.pitch;
  utt.onend = () => { if (activeSpeechBtn === btn) stopSpeech(); };
  utt.onerror = () => { if (activeSpeechBtn === btn) stopSpeech(); };
  synth.speak(utt);
}

function extractChoiceDeckOptions(text = '') {
  const src = String(text ?? '');
  const m = /```[ \t]*OPTIONS[^\n]*\n([\s\S]*?)```|【选项[】\]]\s*([\s\S]*)$/i.exec(src);
  if (!m) return { cleanText: src, options: [] };
  const block = (m[1] ?? m[2] ?? '').trim();
  const options = [];
  for (const line of block.split(/\r?\n/)) {
    const t = line.trim().replace(/^(?:\d+\s*[.、)．]|[-•・*])\s*/, '');
    if (t) options.push(t);
  }
  const cleanText = `${src.slice(0, m.index)}${src.slice(m.index + m[0].length)}`.trim();
  return { cleanText, options: options.slice(0, 6) };
}

async function translateMsg(messageId, force = false) {
  if (!state.chatId) return;
  try {
    await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${messageId}/translate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force }),
    });
    await refreshChat({ preserveScroll: true });
    say('翻译完成');
  } catch (err) { say(`翻译失败：${err.message}`, true); }
}

async function imagineForPrompt(promptText) {
  if (!state.chatId) return;
  const prompt = String(promptText ?? '').trim();
  if (!prompt) { say('先输入画面描述或使用 `/imagine 描述词`', true); return; }
  say('正在生成插画…');
  try {
    await api(`/api/chats/${encodeURIComponent(state.chatId)}/imagine`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, inject: true }),
    });
    await refreshChat();
    say('插画已生成并加入对话');
  } catch (err) { say(`生图失败：${err.message}`, true); }
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 把正文里的「对白」单独着色：只动文本节点，代码/链接/按钮不碰。 */
function wrapDialogue(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest('pre, code, a, button, textarea')) return NodeFilter.FILTER_REJECT;
      return node.nodeValue.includes('「') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const match of text.matchAll(/「[^」]*」/g)) {
      if (match.index > cursor) frag.append(document.createTextNode(text.slice(cursor, match.index)));
      frag.append(el('span', { class: 'dlg', text: match[0] }));
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) frag.append(document.createTextNode(text.slice(cursor)));
    node.replaceWith(frag);
  }
}

function attachmentNode(a) {
  if (!a) return null;
  const name = a.name || '附件';
  const isImage = !!a.url && (String(a.mime || '').startsWith('image/') || /\.(png|jpe?g|webp|gif|avif)$/i.test(name));
  if (isImage) {
    return el('img', { class: 'msg-attach-img', src: a.url, alt: name, loading: 'lazy', title: '点击查看大图' });
  }
  const size = fmtBytes(a.size);
  const card = el('div', { class: 'msg-file-card' },
    el('span', { class: 'msg-file-icon', 'aria-hidden': 'true', text: '📄' }),
    el('span', { class: 'msg-file-copy' },
      el('b', { text: name }),
      el('small', { text: [size, '附件'].filter(Boolean).join(' · ') })));
  if (a.url) {
    card.append(el('a', { class: 'msg-file-dl', href: a.url, download: name, text: '下载' }));
  } else if (a.textContent) {
    card.append(el('button', {
      class: 'msg-file-dl',
      type: 'button',
      text: '下载',
      onclick: () => {
        const url = URL.createObjectURL(new Blob([a.textContent], { type: 'text/plain;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      },
    }));
  }
  return card;
}

const lightboxDialog = $('#lightbox');
const lightboxState = { items: [], index: 0, preloads: [] };

function renderLightboxSlide() {
  if (!lightboxDialog || !lightboxState.items.length) return;
  const idx = lightboxState.index;
  const item = lightboxState.items[idx];
  const img = $('#lightbox-img');
  const vid = $('#lightbox-video');
  const prevBtn = $('#lightbox-prev');
  const nextBtn = $('#lightbox-next');
  const countEl = $('#lightbox-count');
  const capEl = $('#lightbox-cap');

  if (vid) {
    vid.pause();
    vid.removeAttribute('src');
    vid.load();
  }

  if (item.videoUrl) {
    if (img) img.hidden = true;
    if (vid) {
      vid.hidden = false;
      vid.poster = item.poster || '';
      vid.src = item.videoUrl;
      vid.play().catch(() => {});
    }
  } else if (img) {
    if (vid) vid.hidden = true;
    img.hidden = false;
    if (item.srcset) img.srcset = item.srcset;
    else img.removeAttribute('srcset');
    img.src = item.src;
    img.alt = item.caption || '查看大图';
  }

  const multi = lightboxState.items.length > 1;
  if (prevBtn) prevBtn.hidden = !multi;
  if (nextBtn) nextBtn.hidden = !multi;
  if (countEl) countEl.textContent = multi ? `${idx + 1} / ${lightboxState.items.length}` : '';
  if (capEl) capEl.textContent = item.caption || '';

  // 与原站 ImageViewer 一致：后台预加载前后相邻大图
  lightboxState.preloads = [];
  if (multi) {
    const len = lightboxState.items.length;
    for (const nIdx of new Set([(idx - 1 + len) % len, (idx + 1) % len])) {
      if (nIdx === idx) continue;
      const neighbor = lightboxState.items[nIdx];
      if (!neighbor?.src || neighbor.videoUrl) continue;
      const pre = new Image();
      if (neighbor.srcset) pre.srcset = neighbor.srcset;
      pre.src = neighbor.src;
      lightboxState.preloads.push(pre);
    }
  }
}

function stepLightbox(delta) {
  const len = lightboxState.items.length;
  if (len <= 1) return;
  lightboxState.index = ((lightboxState.index + delta) % len + len) % len;
  renderLightboxSlide();
}

function openLightbox(srcOrOpts, caption = '') {
  if (!lightboxDialog) return;
  if (srcOrOpts && typeof srcOrOpts === 'object' && Array.isArray(srcOrOpts.items)) {
    const valid = srcOrOpts.items.filter((x) => x && (x.src || x.videoUrl));
    if (!valid.length) return;
    lightboxState.items = valid;
    lightboxState.index = Math.max(0, Math.min(valid.length - 1, Number(srcOrOpts.index) || 0));
  } else {
    const src = String(srcOrOpts ?? '').trim();
    if (!src) return;
    lightboxState.items = [{ src, caption }];
    lightboxState.index = 0;
  }
  renderLightboxSlide();
  if (!lightboxDialog.open) lightboxDialog.showModal();
}

$('#lightbox-close')?.addEventListener('click', () => lightboxDialog?.close());
$('#lightbox-prev')?.addEventListener('click', (ev) => { ev.stopPropagation(); stepLightbox(-1); });
$('#lightbox-next')?.addEventListener('click', (ev) => { ev.stopPropagation(); stepLightbox(1); });
lightboxDialog?.addEventListener('close', () => {
  const vid = $('#lightbox-video');
  if (vid) { vid.pause(); vid.removeAttribute('src'); vid.load(); }
});
lightboxDialog?.addEventListener('click', (event) => {
  if (event.target === lightboxDialog || event.target.id === 'lightbox-stage') lightboxDialog.close();
});
lightboxDialog?.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowLeft') { event.preventDefault(); stepLightbox(-1); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); stepLightbox(1); }
});
{
  let swipeStartX = null;
  const stageEl = $('#lightbox-stage');
  stageEl?.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    swipeStartX = ev.clientX;
  });
  stageEl?.addEventListener('pointerup', (ev) => {
    if (swipeStartX === null) return;
    const dx = swipeStartX - ev.clientX;
    swipeStartX = null;
    if (Math.abs(dx) > 50) stepLightbox(dx > 0 ? 1 : -1);
  });
  stageEl?.addEventListener('pointercancel', () => { swipeStartX = null; });
}

document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const img = event.target.closest('.msg-scene-fig img, .msg-attachments img, .msg-attach-img, .msg-generated img');
  if (!img) return;
  event.preventDefault();
  const gallery = img.closest('.msg-scene-gallery');
  if (gallery) {
    const imgs = $$('img', gallery);
    const index = Math.max(0, imgs.indexOf(img));
    openLightbox({
      items: imgs.map((n) => ({ src: n.getAttribute('src') || '', caption: n.getAttribute('alt') || '' })),
      index,
    });
    return;
  }
  openLightbox(img.getAttribute('src'), img.getAttribute('alt') || '');
});

function bubble(m, { last = false } = {}) {
  const role = m.role === 'user' ? 'user' : 'assistant';
  const rawBody = String(m.body || m.raw || '').replace(/\s+$/, '');
  const parsedDeck = role === 'assistant' ? extractChoiceDeckOptions(rawBody) : { cleanText: rawBody, options: [] };
  const body = parsedDeck.cleanText;
  const renderedBody = applyDisplayRegex(body, role === 'user' ? 'user' : 'char');
  const bubbleNode = el('div', { class: 'bubble md-body' });
  bubbleNode.innerHTML = renderMarkdownHtml(renderedBody);
  wrapDialogue(bubbleNode);

  const makeSceneFigure = (img) => {
    const mediaEl = img.videoUrl
      ? el('video', {
          src: img.videoUrl,
          poster: img.posterUrl || img.url || null,
          autoplay: 'autoplay',
          loop: 'loop',
          muted: 'muted',
          playsinline: 'playsinline',
        })
      : el('img', { src: img.url, alt: img.caption || img.tag || '情境配图', loading: 'lazy' });
    if (mediaEl.tagName === 'VIDEO') { mediaEl.muted = true; mediaEl.autoplay = true; }
    return el('figure', { class: 'msg-scene-fig' },
      el('a', { href: img.videoUrl || img.url, target: '_blank', rel: 'noopener' }, mediaEl),
      ...(img.caption ? [el('figcaption', { text: img.caption })] : []));
  };

  const trailingSceneImages = [];
  if (role === 'assistant' && Array.isArray(m.meta?.sceneImages) && m.meta.sceneImages.length) {
    const blocks = [...bubbleNode.children];
    const placements = [];
    for (const img of m.meta.sceneImages) {
      if (Number.isInteger(img.afterParagraph) && img.afterParagraph >= 0 && blocks[img.afterParagraph]) {
        placements.push({ target: blocks[img.afterParagraph], img });
      } else {
        trailingSceneImages.push(img);
      }
    }
    for (const { target, img } of placements.reverse()) {
      target.after(makeSceneFigure(img));
    }
  }

  const speakerLabel = role === 'assistant'
    ? (m.speakerName || state.chat?.characterName || '角色')
    : '你';
  const kids = [el('div', { class: 'who', text: speakerLabel })];

  if (Array.isArray(m.meta?.attachments) && m.meta.attachments.length) {
    kids.push(el('div', { class: 'msg-attachments' }, ...m.meta.attachments.map(attachmentNode).filter(Boolean)));
  }
  if (role === 'assistant' && m.meta?.director?.beat) {
    kids.push(el('details', { class: 'msg-extra-details' },
      el('summary', { text: `导演节拍（${m.meta.director.pacing || 'balanced'}）：${m.meta.director.beat.slice(0, 36)}` }),
      el('pre', { text: JSON.stringify(m.meta.director, null, 2) })));
  }
  if (role === 'assistant' && Array.isArray(m.meta?.toolCalls) && m.meta.toolCalls.length) {
    kids.push(el('details', { class: 'msg-extra-details' },
      el('summary', { text: `工具调用 × ${m.meta.toolCalls.length}（${m.meta.toolCalls.map((t) => t.name).join(' / ')}）` }),
      el('pre', { text: JSON.stringify(m.meta.toolCalls, null, 2) })));
  }
  if (role === 'assistant' && m.meta?.reasoning) {
    const shownReasoning = applyDisplayRegex(m.meta.reasoning, 'reasoning');
    kids.push(el('details', { class: 'thinking' },
      el('summary', { text: `思考过程 · ${shownReasoning.length} 字` }),
      el('pre', { text: shownReasoning })));
  }
  kids.push(bubbleNode);
  if (trailingSceneImages.length) {
    kids.push(el('div', { class: 'msg-scene-gallery' }, ...trailingSceneImages.map(makeSceneFigure)));
  }
  if (Array.isArray(m.meta?.generatedImages) && m.meta.generatedImages.length) {
    kids.push(el('div', { class: 'msg-generated' }, ...m.meta.generatedImages.map((g) => el('div', {},
      el('img', { src: g.url, alt: g.prompt || '插画' }),
      el('div', { class: 'row', style: 'margin-top:4px' },
        el('a', { class: 'link-btn', href: g.url, download: `${g.id || 'imagine'}.png`, text: '下载原图' }),
        el('button', { class: 'link-btn', type: 'button', text: '同词重画', onclick: () => imagineForPrompt(g.prompt) }))))));
  }
  if (m.meta?.translation?.text) {
    kids.push(el('div', { class: 'msg-translation' },
      el('span', { class: 'dim micro', text: `[${m.meta.translation.targetLang}] ` }),
      el('span', { text: m.meta.translation.text })));
  }

  const node = el('div', {
    class: `msg ${role}`,
    dataset: { id: m.id ?? '', ...(last ? { last: '1' } : {}) },
  });

  const makeFoot = () => {
    if (!m.id) return null;
    const actions = [];
    const moreItems = [];
    const variants = Array.isArray(m.meta?.variants) ? m.meta.variants : [];
    const totalVars = Math.max(1, variants.length);
    const vIdx = variants.length
      ? (Number.isInteger(m.meta?.variantIndex) ? m.meta.variantIndex : variants.length - 1)
      : 0;
    if (variants.length > 1) node.dataset.hasVariants = '1';
    const hasUser = (state.chat?.messages ?? []).some((x) => x.role === 'user');

    const closeMenu = (btn) => btn?.closest('.msg-more')?.removeAttribute('open');
    const menuBtn = (text, fn, cls = '') => {
      const b = el('button', { class: `link-btn ${cls}`.trim(), type: 'button', text });
      b.addEventListener('click', () => { closeMenu(b); fn(b); });
      return b;
    };

    if (role === 'assistant') {
      // 酒馆式 Swipe：最后一条在末尾点 ▶ 直接保留原稿并生成新变体
      if (variants.length > 1 || (last && hasUser)) {
        const atEnd = vIdx >= totalVars - 1;
        actions.push(el('span', { class: 'variant-pager' },
          el('button', {
            class: 'link-btn',
            type: 'button',
            text: '◀',
            disabled: variants.length <= 1 ? 'disabled' : null,
            title: '上一条变体',
            'aria-label': '上一条变体',
            onclick: () => {
              if (variants.length > 1) selectVariant(m.id, (vIdx - 1 + variants.length) % variants.length);
            },
          }),
          el('span', { class: 'variant-count', text: `${vIdx + 1}/${totalVars}` }),
          el('button', {
            class: 'link-btn',
            type: 'button',
            text: atEnd && last && hasUser ? '▶+' : '▶',
            title: atEnd && last && hasUser ? '保留原稿并刷一条新回复' : '下一条变体',
            'aria-label': atEnd && last && hasUser ? '刷一条新回复' : '下一条变体',
            onclick: () => {
              if (atEnd && last && hasUser) branchReply(m.id);
              else if (variants.length > 1) selectVariant(m.id, (vIdx + 1) % variants.length);
            },
          })));
      }
      if (last) actions.push(el('button', { class: 'link-btn', type: 'button', text: '续写', onclick: () => continueReply() }));
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '编辑', onclick: () => startEdit(node, m, { last }) }));
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '复制', onclick: () => copyText(body) }));

      moreItems.push(menuBtn('重生成（覆写）', () => regenerate(m.id)));
      moreItems.push(menuBtn('朗读', (b) => speakText(renderedBody, b, m.characterId)));
      moreItems.push(menuBtn(m.meta?.translation ? '重新翻译' : '翻译', () => translateMsg(m.id, !!m.meta?.translation)));
      moreItems.push(menuBtn('删除', () => deleteMsg(m.id), 'danger'));
    } else {
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '编辑', onclick: () => startEdit(node, m, { last }) }));
      actions.push(el('button', { class: 'link-btn', type: 'button', text: '复制', onclick: () => copyText(body) }));
      moreItems.push(menuBtn('从这重来', () => regenerate(m.id, { fromUser: true })));
      moreItems.push(menuBtn(m.meta?.translation ? '重新翻译' : '翻译', () => translateMsg(m.id, !!m.meta?.translation)));
      moreItems.push(menuBtn('删除', () => deleteMsg(m.id), 'danger'));
    }

    const more = el('details', { class: 'msg-more' },
      el('summary', { class: 'link-btn', title: '更多操作', 'aria-label': '更多操作', text: '···' }),
      el('div', { class: 'msg-more-menu' }, ...moreItems));

    return el('div', { class: 'msg-foot' },
      el('span', { class: 'stamp', text: m.createdAt ? fmtTime(m.createdAt) : '' }),
      ...actions,
      more);
  };

  const foot = makeFoot();
  if (foot) kids.push(foot);

  if (role === 'assistant') {
    const avatarUrl = m.speakerAvatarUrl || state.chat?.avatarUrl || null;
    const avatarEl = el('div', { class: 'msg-avatar', 'aria-hidden': 'true' },
      avatarUrl ? el('img', { src: avatarUrl, alt: speakerLabel, loading: 'lazy' }) : speakerLabel.slice(0, 1));
    node.append(el('div', { class: 'msg-row' }, avatarEl, el('div', { class: 'msg-col' }, ...kids)));
  } else {
    node.append(...kids);
  }
  return node;
}

async function deleteMsg(messageId) {
  if (state.streaming || !state.chatId) return;
  if (!await askConfirm('确定删除这条消息吗？', { title: '删除消息', okText: '删除', danger: true })) return;
  try {
    await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${messageId}`, { method: 'DELETE' });
    await refreshChat({ preserveScroll: true });
    say('已删除');
  } catch (err) { say(err.message, true); }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    say('已复制');
  } catch { say('复制失败', true); }
}

async function loadOlderMessages() {
  if (!state.chatId || !state.chat?.messages?.length || state.loadingOlder) return;
  const oldestId = state.chat.messages[0].id;
  if (!oldestId) return;
  state.loadingOlder = true;
  const prevHeight = messagesEl.scrollHeight;
  const prevTop = messagesEl.scrollTop;
  try {
    const page = await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages?beforeId=${oldestId}&limit=100`);
    const older = page?.items ?? [];
    state.chat.hasMoreMessages = !!page?.hasMore;
    if (older.length) {
      state.chat.messages = [...older, ...state.chat.messages];
      renderMessages(state.chat.messages, { preserveScroll: true });
      messagesEl.scrollTop = prevTop + (messagesEl.scrollHeight - prevHeight);
    } else {
      $('.load-more-bar', messagesEl)?.remove();
    }
  } catch (err) {
    say(err.message, true);
  } finally {
    state.loadingOlder = false;
  }
}

function renderMessages(list, { preserveScroll = false } = {}) {
  const prevTop = messagesEl.scrollTop;
  messagesEl.replaceChildren();
  if (state.chat?.hasMoreMessages && list.length) {
    const remaining = Math.max(0, (state.chat.totalMessages ?? 0) - list.length);
    messagesEl.append(el('div', { class: 'load-more-bar' },
      el('button', {
        class: 'btn small ghost',
        type: 'button',
        text: remaining ? `加载更早消息（还有 ${remaining} 条）` : '加载更早消息',
        onclick: loadOlderMessages,
      })));
  }
  if (!list.length) {
    messagesEl.append(el('div', { class: 'chat-hint' },
      el('p', { class: 'big', text: '这是新会话。' }),
      el('p', { text: '开场白、场景和角色设定已经在提示词里了。直接说第一句话就行；还没配模型的话，点右上角「模型」。' })));
  }
  list.forEach((m, i) => messagesEl.append(bubble(m, { last: i === list.length - 1 && m.role === 'assistant' })));
  renderChoiceDeck(list);
  if (preserveScroll) messagesEl.scrollTop = prevTop;
  else scrollToBottom(true);
}

function scrollToBottom(force = false) {
  if (force) state.stickToBottom = true;
  if (!force && !state.stickToBottom) {
    updateScrollBottomBtn({ hasNew: true });
    return;
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
  updateScrollBottomBtn();
}

function renderChoiceDeck(list = []) {
  const choiceBar = $('#choice-deck-bar');
  if (!choiceBar) return;
  const lastAst = [...list].reverse().find((x) => x.role === 'assistant');
  const deck = lastAst ? extractChoiceDeckOptions(lastAst.body || lastAst.raw || '') : { options: [] };
  choiceBar.hidden = !deck.options.length;
  choiceBar.replaceChildren(...deck.options.map((opt) => el('button', {
    type: 'button',
    class: 'chip',
    text: opt,
    onclick: () => {
      inputEl.value = opt;
      autoResizeTextarea(inputEl);
      syncSendState();
      inputEl.focus();
    },
  })));
}

/** 局部更新单条消息 DOM 与内存列表，避免流式结束/编辑/切换分支时整屏重建闪烁。 */
function syncSingleMessageNode(msg, { replaceEl = null, isLast = null } = {}) {
  if (!msg || !msg.id) return false;
  if (!state.chat) return false;
  const list = state.chat.messages ?? (state.chat.messages = []);
  const prevLast = list.at(-1);
  const idx = list.findIndex((x) => x.id === msg.id);
  if (idx >= 0) list[idx] = msg;
  else {
    list.push(msg);
    state.chat.totalMessages = (state.chat.totalMessages ?? list.length - 1) + 1;
  }
  const computedLast = isLast ?? (list.at(-1)?.id === msg.id && msg.role === 'assistant');

  // 如果之前最后一条助手消息不再是最后一条，静默重绘那一条以移除「续写/刷卡」按钮
  if (prevLast && prevLast.id !== msg.id && prevLast.role === 'assistant') {
    const prevNode = $(`.msg[data-id="${prevLast.id}"]`, messagesEl);
    if (prevNode) prevNode.replaceWith(bubble(prevLast, { last: false }));
  }

  const nextNode = bubble(msg, { last: computedLast });
  const existing = replaceEl || $(`.msg[data-id="${msg.id}"]`, messagesEl);
  if (existing && existing.parentNode === messagesEl) {
    existing.replaceWith(nextNode);
  } else {
    messagesEl.append(nextNode);
  }
  renderChoiceDeck(list);
  updateMeta(state.chat);
  return true;
}

messagesEl.addEventListener('scroll', () => {
  const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  state.stickToBottom = gap < 80;
  updateScrollBottomBtn();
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
  btn.disabled = state.streaming || (inputEl.value.trim() === '' && !state.attachments.length);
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

function streamSend(chatId, payload, onEvent) {
  const body = typeof payload === 'string' ? { content: payload } : payload;
  return streamRequest(`/api/chats/${encodeURIComponent(chatId)}/messages`, body, onEvent);
}

/** 挂一个「正在生成」的助手气泡（可带思考块与说话人名）。返回 { node, bubble }。 */
function mountAssistantTurn(speakerName = '', avatarUrl = null) {
  const label = speakerName || state.chat?.characterName || '角色';
  const resolvedAvatar = avatarUrl || state.chat?.avatarUrl || null;
  const bubbleEl = el('div', { class: 'bubble md-body', text: '' });
  const col = el('div', { class: 'msg-col' },
    el('div', { class: 'who', text: label }),
    bubbleEl);
  const avatarEl = el('div', { class: 'msg-avatar', 'aria-hidden': 'true' },
    resolvedAvatar ? el('img', { src: resolvedAvatar, alt: label }) : label.slice(0, 1));
  const node = el('div', { class: 'msg assistant streaming' },
    el('div', { class: 'msg-row' }, avatarEl, col));
  messagesEl.append(node);
  const renderer = createStreamRenderer(bubbleEl, () => scrollToBottom());
  return { node, col, bubble: bubbleEl, renderer };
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
    (turn.col || turn.node).insertBefore(box, turn.bubble);
  }
  box._pre.textContent += text;
  box.querySelector('summary').textContent = `思考过程 · ${box._pre.textContent.length} 字`;
}

/** 重生成 / 从某条用户消息重来。fromUser 时保留该条用户消息，删除其后所有回复并重新生成。 */
async function regenerate(messageId, { fromUser = false, skipConfirm = false } = {}) {
  if (state.streaming || !state.chatId) return;
  const msgs = state.chat?.messages ?? [];
  const idx = msgs.findIndex((m) => m.id === messageId);
  if (!skipConfirm && idx >= 0) {
    const trailing = msgs.length - 1 - idx;
    // 最后一条助手消息重生成免确认；中间轮次或从用户消息重来若会删掉多条后续消息，先确认
    if (trailing > 0 && (!fromUser || trailing > 1)) {
      const ok = await askConfirm(
        `此操作将删除其后 ${trailing} 条消息并重新生成，确定继续吗？`,
        { title: fromUser ? '从这重来' : '重生成历史回复', okText: '确认回滚', danger: true },
      );
      if (!ok) return;
    }
  }
  setStreaming(true);
  mountThinkingStatus('正在重新构思回复…');
  scrollToBottom(true);
  let failed = null;
  let turn = null;
  let text = '';
  let finalMsg = null;

  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/regenerate`, { messageId, fromUser }, (type, ev) => {
      if (type === 'rolled-back') {
        $$('.msg[data-id]', messagesEl).forEach((n) => {
          if (Number(n.dataset.id) >= ev.removedFrom) n.remove();
        });
        if (state.chat?.messages) {
          state.chat.messages = state.chat.messages.filter((m) => Number(m.id) < ev.removedFrom);
        }
      } else if (type === 'prompt') {
        renderPromptReport(ev.report);
        setThinkingStatus('等待模型首字…');
      } else if (type === 'reasoning') {
        if (!turn) { removeThinkingStatus(); turn = mountAssistantTurn(); }
        appendReasoning(turn, ev.text);
        scrollToBottom();
      } else if (type === 'delta') {
        if (!turn) { removeThinkingStatus(); turn = mountAssistantTurn(); }
        text += ev.text;
        turn.renderer.update(text);
      } else if (type === 'state') {
        paintWidget(ev.state);
        if (state.chat) state.chat.state = ev.state;
      } else if (type === 'mood') {
        updateSpriteBadge(ev.mood, ev.url);
      } else if (type === 'message' && ev.message) {
        finalMsg = ev.message;
      } else if (type === 'error') {
        failed = ev.message;
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    removeThinkingStatus();
    turn?.renderer?.flush();
    setStreaming(false);
    if (failed) messagesEl.append(el('div', { class: 'notice', text: `出错了：${failed}` }));
    if (!failed && finalMsg && turn) {
      syncSingleMessageNode(finalMsg, { replaceEl: turn.node, isLast: true });
      if (state.stickToBottom) scrollToBottom();
    } else {
      await refreshChat();
    }
  }
}

/** 平行分支：保留原回答并生成新变体。 */
async function branchReply(messageId) {
  if (state.streaming || !state.chatId) return;
  const target = $(`.msg.assistant[data-id="${messageId}"]`, messagesEl) ?? $$('.msg.assistant', messagesEl).at(-1);
  const targetBubble = target?.querySelector('.bubble');
  const targetCol = target?.querySelector('.msg-col') || target;
  target?.querySelector('.thinking')?.remove();
  const renderer = targetBubble ? createStreamRenderer(targetBubble, () => scrollToBottom()) : null;
  setStreaming(true);
  mountThinkingStatus('正在生成新分支…');
  scrollToBottom(true);
  let failed = null;
  let text = '';
  let finalMsg = null;
  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${messageId}/variant`, {}, (type, ev) => {
      if (type === 'prompt') {
        renderPromptReport(ev.report);
        setThinkingStatus('等待模型首字…');
      } else if (type === 'reasoning') {
        removeThinkingStatus();
        if (target && targetBubble) appendReasoning({ node: target, col: targetCol, bubble: targetBubble }, ev.text);
        target?.classList.add('streaming');
        scrollToBottom();
      } else if (type === 'delta') {
        removeThinkingStatus();
        text += ev.text;
        renderer?.update(text);
        target?.classList.add('streaming');
      } else if (type === 'state') {
        paintWidget(ev.state);
        if (state.chat) state.chat.state = ev.state;
      } else if (type === 'mood') {
        updateSpriteBadge(ev.mood, ev.url);
      } else if (type === 'message' && ev.message) {
        finalMsg = ev.message;
      } else if (type === 'error') failed = ev.message;
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    removeThinkingStatus();
    renderer?.flush();
    target?.classList.remove('streaming');
    setStreaming(false);
    if (failed) say(failed, true);
    if (!failed && finalMsg) {
      syncSingleMessageNode(finalMsg, { replaceEl: target, isLast: true });
      if (state.stickToBottom) scrollToBottom();
    } else {
      await refreshChat();
    }
  }
}

async function selectVariant(messageId, index) {
  if (state.streaming || !state.chatId) return;
  try {
    const res = await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${messageId}/variant`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ index }),
    });
    if (res?.state) {
      if (state.chat) state.chat.state = res.state;
      paintWidget(res.state);
    }
    if (res?.message) {
      syncSingleMessageNode(res.message);
    } else {
      await refreshChat({ preserveScroll: true });
    }
  } catch (err) { say(err.message, true); }
}

/** 续写：把增量接在最后一条助手气泡后面。 */
async function continueReply() {
  if (state.streaming || !state.chatId) return;
  const nodes = $$('.msg.assistant', messagesEl);
  const target = nodes.at(-1);
  const targetBubble = target?.querySelector('.bubble');
  const targetCol = target?.querySelector('.msg-col') || target;
  const lastMsgObj = [...(state.chat?.messages ?? [])].reverse().find((m) => m.role === 'assistant');
  const baseText = lastMsgObj?.body ?? targetBubble?.textContent ?? '';
  const renderer = targetBubble ? createStreamRenderer(targetBubble, () => scrollToBottom()) : null;
  setStreaming(true);
  mountThinkingStatus('正在续写…');
  let failed = null;
  let text = '';
  let finalMsg = null;

  try {
    await streamRequest(`/api/chats/${encodeURIComponent(state.chatId)}/continue`, {}, (type, ev) => {
      if (type === 'prompt') {
        renderPromptReport(ev.report);
        setThinkingStatus('等待模型续写…');
      } else if (type === 'reasoning') {
        removeThinkingStatus();
        if (target && targetBubble) appendReasoning({ node: target, col: targetCol, bubble: targetBubble }, ev.text);
        target?.classList.add('streaming');
        scrollToBottom();
      } else if (type === 'delta') {
        removeThinkingStatus();
        text += ev.text;
        renderer?.update(baseText + text);
        target?.classList.add('streaming');
      } else if (type === 'state') {
        paintWidget(ev.state);
        if (state.chat) state.chat.state = ev.state;
      } else if (type === 'message' && ev.message) {
        finalMsg = ev.message;
      } else if (type === 'error') {
        failed = ev.message;
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    removeThinkingStatus();
    renderer?.flush();
    target?.classList.remove('streaming');
    setStreaming(false);
    if (failed) messagesEl.append(el('div', { class: 'notice', text: `出错了：${failed}` }));
    if (!failed && finalMsg) {
      syncSingleMessageNode(finalMsg, { replaceEl: target, isLast: true });
      if (state.stickToBottom) scrollToBottom();
    } else {
      await refreshChat();
    }
  }
}

/** 原地编辑一条消息，保存后可选择从这里重生成。 */
function startEdit(node, message, { last = false } = {}) {
  const bubbleEl = node.querySelector('.bubble');
  if (!bubbleEl || node.querySelector('.bubble-edit')) return;
  const area = el('textarea', { class: 'bubble-edit', rows: '3' });
  area.value = message.body ?? '';
  const cancelEdit = () => {
    node.replaceWith(bubble(message, { last }));
  };
  const doSave = async () => {
    const body = area.value.trim();
    if (!body) { say('正文不能为空', true); return; }
    try {
      const updated = await api(`/api/chats/${encodeURIComponent(state.chatId)}/messages/${message.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      syncSingleMessageNode(updated || { ...message, body }, { replaceEl: node, isLast: last });
      say('已保存');
      if (message.role === 'user' && await askConfirm('要从这条重新生成后面的回复吗？', { title: '重新生成', okText: '重新生成' })) {
        await regenerate(message.id, { fromUser: true, skipConfirm: true });
      }
    } catch (err) { say(err.message, true); }
  };
  area.addEventListener('input', () => autoResizeTextarea(area, Math.round(window.innerHeight * 0.5)));
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSave(); }
  });
  const actions = el('div', { class: 'edit-actions' },
    el('button', { class: 'btn small primary', type: 'button', text: '保存 (Ctrl+Enter)', onclick: doSave }),
    el('button', { class: 'btn small', type: 'button', text: '取消 (Esc)', onclick: cancelEdit }));

  bubbleEl.replaceWith(el('div', { class: 'bubble editing' }, area, actions));
  autoResizeTextarea(area, Math.round(window.innerHeight * 0.5));
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

/** 从服务端重新拉一次会话，DOM 以服务端为准重建（动作类操作后统一走这里）。 */
async function refreshChat({ preserveScroll = false } = {}) {
  if (!state.chatId) return null;
  const fresh = await api(`/api/chats/${encodeURIComponent(state.chatId)}`).catch(() => null);
  if (!fresh) return null;
  state.chat = fresh;
  renderGroupBar(fresh);
  updateSpriteFromMessages(fresh);
  renderMessages(fresh.messages ?? [], { preserveScroll: preserveScroll || !state.stickToBottom });
  paintWidget(fresh.state);
  updateMeta(fresh);
  return fresh;
}

function renderAttachStrip() {
  const box = $('#attach-strip');
  if (!box) return;
  box.hidden = !state.attachments.length;
  box.replaceChildren(...state.attachments.map((att, idx) => el('span', { class: 'attach-chip' },
    att.url ? el('img', { src: att.url, alt: att.name }) : el('span', { text: '📄' }),
    el('span', { text: att.name || '附件' }),
    el('button', {
      type: 'button',
      class: 'link-btn',
      text: '×',
      onclick: () => {
        state.attachments.splice(idx, 1);
        renderAttachStrip();
        syncSendState();
      },
    }))));
}

async function uploadComposerFiles(fileList) {
  for (const f of [...(fileList ?? [])]) {
    try {
      const uploaded = await api(`/api/uploads?filename=${encodeURIComponent(f.name)}`, {
        method: 'POST',
        headers: { 'content-type': f.type || 'application/octet-stream', 'x-filename': encodeURIComponent(f.name) },
        body: f,
      });
      state.attachments.push(uploaded);
    } catch (err) {
      say(`上传失败（${f.name}）：${err.message}`, true);
    }
  }
  renderAttachStrip();
  syncSendState();
}

async function refreshQuickRepliesBar() {
  const bar = $('#quick-replies-bar');
  if (!bar) return;
  try {
    const scope = state.chat?.characterId ? `character:${state.chat.characterId}` : 'global';
    const data = await api(`/api/quick-replies?scope=${encodeURIComponent(scope)}`);
    state.quickReplies = data.items ?? [];
  } catch { state.quickReplies = []; }
  const chips = state.quickReplies.map((q) => el('button', {
    type: 'button',
    class: 'chip',
    title: q.command ? `/${q.command} · ${q.content}` : q.content,
    text: q.label,
    onclick: () => {
      if (q.autoSend) {
        inputEl.value = q.content;
        send();
      } else {
        inputEl.value = inputEl.value ? `${inputEl.value}\n${q.content}` : q.content;
        syncSendState();
        inputEl.focus();
      }
    },
  }));
  bar.hidden = !chips.length;
  if (chips.length) {
    chips.push(el('button', {
      type: 'button',
      class: 'btn tiny ghost',
      text: '+ 管理',
      onclick: () => openExtensionsDialog('qr'),
    }));
  }
  bar.replaceChildren(...chips);
}

async function send() {
  const content = inputEl.value.trim();
  if ((!content && !state.attachments.length) || state.streaming || !state.chatId) return;
  if (content === '/inspect') { inputEl.value = ''; syncSendState(); return openPromptInspector(); }
  if (content === '/memory') { inputEl.value = ''; syncSendState(); return openMemory(); }
  if (content === '/prefs') { inputEl.value = ''; syncSendState(); return openPrefsDialog(); }
  if (content === '/continue') { inputEl.value = ''; syncSendState(); return continueReply(); }
  if (content === '/thinking') { inputEl.value = ''; syncSendState(); toggleReasoningVisibility(); return; }
  if (content === '/widget') {
    inputEl.value = '';
    syncSendState();
    const wp = $('#widget-panel');
    if (wp && !wp.hidden) wp.open = !wp.open;
    return;
  }
  if (content.startsWith('/imagine')) {
    const prompt = content.replace(/^\/imagine\s*/i, '').trim();
    inputEl.value = '';
    syncSendState();
    return imagineForPrompt(prompt);
  }
  if (content === '/booster' || content.startsWith('/booster ')) {
    const arg = content.slice('/booster'.length).trim().toLowerCase();
    const cur = !!state.chat?.knobs?.storyBooster;
    const next = arg === 'off' ? false : (arg === 'on' ? true : !cur);
    const updated = await api(`/api/chats/${encodeURIComponent(state.chatId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { storyBooster: next } }),
    });
    state.chat = updated;
    inputEl.value = '';
    syncSendState();
    say(`故事助推器已${next ? '开启' : '关闭'}`);
    return;
  }
  let manualDirectorNote = '';
  let sendContent = content;
  if (content.startsWith('/director ')) {
    const arg = content.slice('/director '.length).trim();
    if (['hold', 'balanced', 'push', 'off'].includes(arg.toLowerCase())) {
      await api(`/api/chats/${encodeURIComponent(state.chatId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: arg.toLowerCase() === 'off'
            ? { directorEnabled: false }
            : { directorEnabled: true, directorPacing: arg.toLowerCase() },
        }),
      });
      inputEl.value = '';
      syncSendState();
      say(`导演模式已切换：${arg}`);
      return;
    }
    manualDirectorNote = arg;
    sendContent = arg;
  }
  // 匹配快捷回复 `/命令`
  if (sendContent.startsWith('/') && !state.attachments.length) {
    const cmd = sendContent.slice(1).trim();
    const qrHit = state.quickReplies.find((q) => q.command && q.command === cmd);
    if (qrHit) sendContent = qrHit.content;
  }

  const outboundAttachments = [...state.attachments];
  const currentChatId = state.chatId;
  inputEl.value = '';
  saveDraft(currentChatId, '');
  autoResizeTextarea(inputEl);
  state.attachments = [];
  renderAttachStrip();
  syncSendState();
  setStreaming(true);
  $$('.chat-hint', messagesEl).forEach((n) => n.remove());

  const placeholder = el('div', { class: 'msg user' },
    el('div', { class: 'who', text: '你' }),
    ...(outboundAttachments.filter((a) => a.url).length
      ? [el('div', { class: 'msg-attachments' }, ...outboundAttachments.filter((a) => a.url).map((a) => el('img', { src: a.url, alt: a.name })))]
      : []),
    el('div', { class: 'bubble', text: sendContent || '[图片]' }));
  messagesEl.append(placeholder);
  mountThinkingStatus('正在整理记忆与上下文…');
  scrollToBottom(true);

  let turn = null;
  let text = '';
  let failed = null;
  let userSaved = false;
  let lastSpeakerName = '';
  let lastSpeakerAvatar = null;
  let lastFinishedText = '';
  let turnCount = 0;
  let latestAssistantMsg = null;

  try {
    await streamSend(currentChatId, {
      content: sendContent,
      attachments: outboundAttachments,
      manualDirectorNote,
    }, (type, ev) => {
      if (type === 'user' && ev.message) {
        userSaved = true;
        syncSingleMessageNode(ev.message, { replaceEl: placeholder, isLast: false });
      } else if (type === 'turn_start') {
        lastSpeakerName = ev.speakerName || '';
        lastSpeakerAvatar = ev.avatarUrl || null;
        turn = null;
        text = '';
        turnCount++;
        mountThinkingStatus(`${lastSpeakerName || '角色'} 准备发言…`);
      } else if (type === 'retry') {
        setThinkingStatus(ev.reason || '连接波动，正在自动重试…');
        say(ev.reason || '正在自动重试…');
      } else if (type === 'prompt') {
        renderPromptReport(ev.report);
        setThinkingStatus('等待模型首字…');
      } else if (type === 'reasoning') {
        if (!turn) { removeThinkingStatus(); turn = mountAssistantTurn(lastSpeakerName, lastSpeakerAvatar); }
        appendReasoning(turn, ev.text);
        scrollToBottom();
      } else if (type === 'delta') {
        if (!turn) { removeThinkingStatus(); turn = mountAssistantTurn(lastSpeakerName, lastSpeakerAvatar); }
        text += ev.text;
        lastFinishedText = text;
        turn.renderer.update(text);
      } else if (type === 'mood') {
        updateSpriteBadge(ev.mood, ev.url);
      } else if (type === 'error') {
        failed = ev.message;
      } else if (type === 'state') {
        paintWidget(ev.state);
        if (state.chat) state.chat.state = ev.state;
        if (ev.dropped?.length) console.warn('状态字段被丢弃：', ev.dropped);
      } else if (type === 'message' && ev.message) {
        latestAssistantMsg = ev.message;
        if (ev.message.body) lastFinishedText = ev.message.body;
        if (turn) {
          turn.renderer.flush();
          syncSingleMessageNode(ev.message, { replaceEl: turn.node, isLast: true });
          turn = null;
        }
      }
    });
  } catch (err) {
    failed = err.name === 'AbortError' ? null : err.message;
  } finally {
    state.controller = null;
    removeThinkingStatus();
    turn?.renderer?.flush();
    setStreaming(false);
    if (failed && !userSaved && !inputEl.value.trim()) {
      inputEl.value = sendContent;
      saveDraft(currentChatId, sendContent);
      autoResizeTextarea(inputEl);
      syncSendState();
    }
    if (failed) say(`出错了：${failed}`, true);
    if (failed || (!latestAssistantMsg && turnCount <= 1)) {
      await refreshChat();
    } else if (state.stickToBottom) {
      scrollToBottom();
    }
    if (!isTouchDevice() && !failed) inputEl.focus();
    if (!failed && state.chat?.tts?.autoPlay && lastFinishedText) {
      speakText(lastFinishedText, null, state.chat.characterId);
    }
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

  const cacheLine = report.cache?.mode === 'auto'
    ? `缓存模式 auto · 稳定前缀 ${Math.round((report.cache.ratio ?? 0) * 100)}%（${report.cache.staticTokens} tok） · 动态尾缀 ${report.cache.dynamicTokens} tok`
    : null;
  const lines = [
    `预算 ${report.budget} tok · 估算 ${report.used} · 剩余 ${report.remaining}`,
    `历史 ${report.historyKept}/${report.historyTotal} 条`,
    ...(cacheLine ? [cacheLine] : []),
    '',
    ...(report.segments ?? []).map((s) => `${s.kept ? '✔' : '✘'} ${String(s.key).padEnd(14)} ${String(s.tokens).padStart(6)} tok  ${s.cacheZone === 'dynamic' && report.cache?.mode === 'auto' ? '[尾] ' : ''}${s.reason ?? ''}`),
  ];
  if (report.dropped?.length) lines.push('', `因预算被丢：${report.dropped.join(', ')}`);
  const pr = $('#prompt-report'); if (pr) pr.textContent = lines.join('\n');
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
      ? `偏好旋钮：正反馈=${j.knobs.positiveBiasLevel} · 防代演=${j.knobs.userImpersonationLevel} · 接力=${j.knobs.contextRelayMode} · 助推器=${j.knobs.storyBooster ? '开' : '关'} · 多图=${j.knobs.multiImageReply ? '开' : '关'} · 世界书位置=${j.report?.lorebookPosition ?? 'before_char'}`
      : '';
    const lines = [
      `模型：${j.model}（${j.provider}）· 估算 ${j.report.used}/${j.report.budget} tok`,
      knobText,
      loreText,
      '',
      '── 分段 ──',
      ...(j.segments ?? []).map((s) => `${s.kept ? '✔' : '✘'} ${s.key}  ${s.tokens} tok（${s.chars} 字）\n${s.text ? s.text : '（空）'}\n`),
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
  items.push({ key: 'expressions', label: '表情差分', hint: 'sprites' });
  items.push({ key: 'voice', label: '音色设置', hint: 'tts' });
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
  else if (editor.active === 'expressions') renderExpressionsPane(pane);
  else if (editor.active === 'voice') renderVoicePane(pane);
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
  if (key === 'expressions') {
    const n = Object.keys(editor.payload.expressions ?? {}).length + (editor.payload.sceneMedia ?? []).length;
    return n ? `${n}张` : '';
  }
  if (key === 'voice') return editor.payload.voice?.voice ? editor.payload.voice.voice : '';
  const stat = editor.payload.stats.find((s) => s.key === key);
  return stat?.filled ? `${stat.chars}字` : '';
}

function mountMediaSection(pane, { title, hint, keyPlaceholder, extraPlaceholder = null, emptyText, btnLabel, items, onUpload, onDelete }) {
  const keyIn = el('input', { placeholder: keyPlaceholder });
  const extraIn = extraPlaceholder ? el('input', { placeholder: extraPlaceholder }) : null;
  const fileIn = el('input', { type: 'file', accept: 'image/*' });
  const upBtn = el('button', {
    type: 'button',
    class: 'btn small primary',
    text: btnLabel,
    onclick: async () => {
      const k = keyIn.value.trim();
      const f = fileIn.files?.[0];
      if (!k || !f) { say('先填写标签/键名并选择图片文件', true); return; }
      try {
        await onUpload(k, extraIn?.value.trim() ?? '', f);
        keyIn.value = '';
        if (extraIn) extraIn.value = '';
        fileIn.value = '';
      } catch (err) { say(err.message, true); }
    },
  });
  const gridBox = el('div', { class: 'expr-grid' }, ...items.map((it) => el('div', { class: 'expr-card' },
    it.videoUrl
      ? el('video', { src: it.videoUrl, poster: it.posterUrl || it.url, muted: 'muted', loop: 'loop', autoplay: 'autoplay', playsinline: 'playsinline' })
      : el('img', { src: it.url, alt: it.caption || it.tag }),
    el('strong', { class: 'small', text: it.tag }),
    ...(it.caption && it.caption !== it.tag ? [el('span', { class: 'dim micro', text: it.caption })] : []),
    el('button', {
      type: 'button',
      class: 'btn tiny danger-ghost',
      text: '删除',
      onclick: () => onDelete(it.tag),
    }))));
  pane.append(
    el('h3', { text: title }),
    el('p', { class: 'hint', text: hint }),
    ...(extraIn
      ? [el('div', { class: 'grid2' }, keyIn, extraIn), el('div', { class: 'row', style: 'margin:8px 0' }, fileIn, upBtn)]
      : [el('div', { class: 'grid2' }, keyIn, fileIn), el('div', { class: 'row', style: 'margin:8px 0' }, upBtn)]),
    items.length ? gridBox : el('p', { class: 'dim small', text: emptyText }),
  );
}

function renderExpressionsPane(pane) {
  const exprs = editor.payload.expressions ?? {};
  const scenes = editor.payload.sceneMedia ?? [];
  mountMediaSection(pane, {
    title: '表情差分立绘（Expressions）',
    hint: '给角色绑定不同情绪的图片；对话中模型输出 [mood:happy] 或情绪吻合时会自动切换。',
    keyPlaceholder: '情绪键名：happy / sad / angry / shy / surprised / neutral',
    emptyText: '还没有绑定表情图。',
    btnLabel: '上传并绑定表情',
    items: Object.entries(exprs).map(([tag, url]) => ({ tag, caption: tag, url })),
    onUpload: async (emo, _, f) => {
      const res = await api(`/api/characters/${encodeURIComponent(editor.id)}/expressions?emotion=${encodeURIComponent(emo)}`, {
        method: 'POST', headers: { 'content-type': f.type || 'image/png' }, body: f,
      });
      editor.payload.expressions = res.expressions;
      renderEditor();
      say(`已添加「${emo}」表情立绘`);
    },
    onDelete: async (emo) => {
      const res = await api(`/api/characters/${encodeURIComponent(editor.id)}/expressions/${encodeURIComponent(emo)}`, { method: 'DELETE' });
      editor.payload.expressions = res.expressions;
      renderEditor();
      say(`已移除 ${emo}`);
    },
  });
  pane.append(el('hr', { style: 'margin:18px 0' }));
  mountMediaSection(pane, {
    title: '情境多图 / CG 库（Multi-Image Reply）',
    hint: `在会话「偏好」开启「包含多张图像的回复」后，模型会在合适段落自动插入 1–3 张图（含下方情境图及上方 ${Object.keys(exprs).length} 张表情图）。`,
    keyPlaceholder: '情境标签（如 rain_alley / library_night）',
    extraPlaceholder: '画面描述（给模型挑图用，如：雨夜旧钟楼前的石阶）',
    emptyText: '还没有额外情境图（开启多图模式时也会自动复用上方表情立绘）。',
    btnLabel: '上传情境图',
    items: scenes,
    onUpload: async (tag, caption, f) => {
      const qs = new URLSearchParams({ tag, caption: caption || tag });
      const res = await api(`/api/characters/${encodeURIComponent(editor.id)}/scene-media?${qs}`, {
        method: 'POST', headers: { 'content-type': f.type || 'image/png' }, body: f,
      });
      editor.payload.sceneMedia = res.sceneMedia;
      renderEditor();
      say(`已添加「${tag}」情境图`);
    },
    onDelete: async (tag) => {
      const res = await api(`/api/characters/${encodeURIComponent(editor.id)}/scene-media/${encodeURIComponent(tag)}`, { method: 'DELETE' });
      editor.payload.sceneMedia = res.sceneMedia;
      renderEditor();
      say(`已移除 ${tag}`);
    },
  });
}

function renderVoicePane(pane) {
  const v = { ...(editor.payload.voice ?? {}) };
  const provSel = el('select', {},
    el('option', { value: '', text: '跟随全局 TTS 设置' }),
    el('option', { value: 'browser', text: '浏览器原生朗读' }),
    el('option', { value: 'openai', text: 'OpenAI / 兼容 TTS' }),
    el('option', { value: 'custom', text: '自定义 HTTP TTS' }),
    el('option', { value: 'fake', text: '本地模拟音频流' }));
  provSel.value = v.provider ?? '';
  const voiceIn = el('input', { value: v.voice ?? '', placeholder: '例如：nova / alloy / zh-CN-XiaoxiaoNeural' });
  const speedIn = el('input', { type: 'number', min: '0.25', max: '4', step: '0.05', value: String(v.speed ?? 1) });
  const pitchIn = el('input', { type: 'number', min: '0.5', max: '2', step: '0.05', value: String(v.pitch ?? 1) });
  const langIn = el('input', { value: v.lang ?? '', placeholder: 'zh-CN / ja-JP / en-US' });
  const saveVoiceBtn = el('button', {
    type: 'button',
    class: 'btn small primary',
    text: '保存角色音色',
    onclick: async () => {
      try {
        const updated = await api(`/api/characters/${encodeURIComponent(editor.id)}/voice`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: provSel.value,
            voice: voiceIn.value.trim(),
            speed: Number(speedIn.value) || 1,
            pitch: Number(pitchIn.value) || 1,
            lang: langIn.value.trim(),
          }),
        });
        editor.payload = updated;
        renderEditor();
        say('角色音色绑定已保存');
      } catch (err) { say(err.message, true); }
    },
  });
  pane.append(
    el('h3', { text: '角色专属音色绑定（TTS）' }),
    el('p', { class: 'hint', text: '在这里为该角色指定独立音色与语速；不填则跟随全局设置。' }),
    el('div', { class: 'grid2' },
      el('label', { class: 'field' }, el('span', { text: 'TTS 服务商覆盖' }), provSel),
      el('label', { class: 'field' }, el('span', { text: '音色名（voice）' }), voiceIn)),
    el('div', { class: 'grid2' },
      el('label', { class: 'field' }, el('span', { text: '语速（speed）' }), speedIn),
      el('label', { class: 'field' }, el('span', { text: '音高（pitch，浏览器有效）' }), pitchIn)),
    el('label', { class: 'field' }, el('span', { text: '语言代码' }), langIn),
    el('div', { class: 'row', style: 'margin-top:8px' }, saveVoiceBtn),
  );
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
        el('div', { class: 'field-row' }, worldSel, newWorldBtn,
          el('button', {
            type: 'button',
            class: 'btn small ghost',
            text: '管理世界书',
            onclick: () => openWorldDialog(editor.draft.worldId),
          })))),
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
    onclick: async () => {
      if (w.template?.trim() && !await askConfirm('覆盖当前未保存的状态栏草稿吗？', { title: '覆盖模板', okText: '覆盖', danger: true })) return;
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
    f.elements.maxTokens.value = s.maxTokens ?? 16384;
    $$('.maxtokens-chip').forEach((b) => {
      b.onclick = () => {
        f.elements.maxTokens.value = b.dataset.val ?? '16384';
        syncOutputs();
        markSource('maxTokens', 'draft');
      };
    });
    f.elements.budget.value = s.budget ?? 12000;
    f.elements.historyLimit.value = s.historyLimit ?? 24;
    f.elements.apiKey.value = '';
    f.elements.apiKey.placeholder = s.hasKey ? `${s.apiKey}（已保存，留空不改）` : 'sk-…';

    // M11：向量记忆 / 决策模型
    f.elements.embedding.checked = !!s.embedding;
    f.elements.embeddingModel.value = s.embeddingModel ?? '';
    f.elements.embeddingBaseUrl.value = s.embeddingBaseUrl ?? '';
    f.elements.embeddingApiKey.value = '';
    f.elements.embeddingApiKey.placeholder = s.hasEmbeddingKey ? `${s.embeddingApiKey}（已保存，留空不改）` : '留空复用主 key';
    f.elements.embeddingBatch.value = s.embeddingBatch ?? 16;
    f.elements.decision.checked = !!s.decision;
    f.elements.decisionModel.value = s.decisionModel ?? '';
    f.elements.decisionBaseUrl.value = s.decisionBaseUrl ?? '';
    f.elements.decisionMode.value = s.decisionMode ?? 'systemone';
    f.elements.decisionApiKey.value = '';
    f.elements.decisionApiKey.placeholder = s.hasDecisionKey ? `${s.decisionApiKey}（已保存，留空不改）` : '留空复用主 key';
    $('#embedding-hint').textContent = '';
    $('#embedding-hint').classList.remove('err');
    $('#decision-hint').textContent = '';
    $('#decision-hint').classList.remove('err');
    if (f.elements.promptCacheMode) f.elements.promptCacheMode.value = s.promptCacheMode ?? 'off';
    if (f.elements.auxModel) f.elements.auxModel.value = s.auxModel ?? '';
    if (f.elements.auxProvider) f.elements.auxProvider.value = s.auxProvider ?? '';
    if (f.elements.auxBaseUrl) f.elements.auxBaseUrl.value = s.auxBaseUrl ?? '';
    if (f.elements.auxApiKey) {
      f.elements.auxApiKey.value = '';
      f.elements.auxApiKey.placeholder = s.hasAuxKey ? `已存（${s.auxApiKey}），留空不变` : '留空复用主 key';
    }
    f.elements.regexRules.value = (s.regexRules ?? []).map(formatRegexLine).filter(Boolean).join('\n');
    state.appSettings = s;
    const setOpt = (name, val) => { if (f.elements[name]) f.elements[name].value = val ?? ''; };
    setOpt('visionMode', s.visionMode ?? 'auto');
    if (f.elements.retryOnFailure) f.elements.retryOnFailure.checked = s.retryOnFailure !== false;
    setOpt('imageProvider', s.imageProvider ?? 'fake');
    setOpt('imageModel', s.imageModel ?? 'gpt-image-1');
    setOpt('imageBaseUrl', s.imageBaseUrl ?? '');
    if (f.elements.imageApiKey) {
      f.elements.imageApiKey.value = '';
      f.elements.imageApiKey.placeholder = s.hasImageKey ? `${s.imageApiKey}（已保存，留空不变）` : '留空复用主 key';
    }
    setOpt('translateTargetLang', s.translateTargetLang ?? 'zh-CN');
    setOpt('translateModel', s.translateModel ?? '');
    setOpt('translateBaseUrl', s.translateBaseUrl ?? '');
    if (f.elements.translateApiKey) {
      f.elements.translateApiKey.value = '';
      f.elements.translateApiKey.placeholder = s.hasTranslateKey ? `${s.translateApiKey}（已保存，留空不变）` : '留空复用主 key';
    }
    setOpt('ttsProvider', s.ttsProvider ?? 'browser');
    setOpt('ttsVoice', s.ttsVoice ?? 'alloy');
    setOpt('ttsSpeed', s.ttsSpeed ?? 1.0);
    setOpt('ttsBaseUrl', s.ttsBaseUrl ?? '');
    if (f.elements.ttsApiKey) {
      f.elements.ttsApiKey.value = '';
      f.elements.ttsApiKey.placeholder = s.hasTtsKey ? `${s.ttsApiKey}（已保存，留空不变）` : '留空复用主 key';
    }
    setOpt('ttsReadMode', s.ttsReadMode ?? 'all');
    if (f.elements.ttsSkipCode) f.elements.ttsSkipCode.checked = s.ttsSkipCode !== false;
    if (f.elements.ttsSkipTags) f.elements.ttsSkipTags.checked = s.ttsSkipTags !== false;
    if (f.elements.ttsAutoPlay) f.elements.ttsAutoPlay.checked = !!s.ttsAutoPlay;
    const bHint = $('#backup-hint');
    if (bHint) bHint.textContent = '';
    if (s.embedding) {
      const q = state.chatId ? `?chatId=${encodeURIComponent(state.chatId)}` : '';
      api(`/api/vector/status${q}`).then((vs) => {
        if (vs?.staleCount > 0 && !$('#embedding-hint').textContent) {
          $('#embedding-hint').textContent = `当前库还有 ${vs.staleCount} 条旧模型索引，可点「清理旧模型索引」。`;
        }
      }).catch(() => {});
    }

    for (const [field, source] of Object.entries(s.sources ?? {})) markSource(field, source);

    const notes = $('#settings-notes');
    const list = [...(s.notes ?? [])];
    if (s.demoMode) list.push('当前实例是用 --fake 起的（演示模式）。它只影响「没存过配置」的情况，你保存的值仍然优先。');
    notes.hidden = list.length === 0;
    notes.textContent = list.join('\n');

    renderGatewayChips();
    renderHeaderPresets();
    const matchedGw = gatewayCatalog.find((g) => g.baseUrl && g.baseUrl === (s.baseUrl ?? ''));
    renderModelQuickChips(matchedGw?.recommendedModels ?? []);
    syncOutputs();
    $('#model-hint').textContent = '模型名手打容易错，点「拉取列表」从网关取。';
    $('#model-hint').classList.remove('err');
    $('#settings-hint').textContent = s.hasKey
      ? '已配置 key。'
      : '还没配 key：填一个，或者在自定义请求头里写 Authorization。';
    $('#settings-dialog').showModal();
  } catch (err) { say(err.message, true); }
}

function renderModelQuickChips(models = []) {
  const box = $('#model-quick-chips');
  if (!box) return;
  const list = Array.isArray(models) ? models.filter(Boolean) : [];
  box.hidden = list.length === 0;
  box.replaceChildren(...list.map((id) => el('button', {
    class: 'chip',
    type: 'button',
    text: id,
    onclick: () => {
      const f = $('#settings-form');
      f.elements.model.value = id;
      markSource('model', 'draft');
    },
  })));
}

/** 一键网关：把协议、地址、模型、请求头一起填好。 */
function applyGateway(g) {
  const f = $('#settings-form');
  f.elements.provider.value = g.provider;
  f.elements.baseUrl.value = g.baseUrl || '';
  f.elements.model.value = g.model || '';
  f.elements.headers.value = formatHeaders(g.headers);
  for (const field of ['provider', 'baseUrl', 'model', 'headers']) markSource(field, 'draft');
  renderModelQuickChips(g.recommendedModels ?? []);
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

/** 拉 embedding 类型模型，并顺手把网关给的 api.embeddings.base_url 填进地址栏。 */
async function fetchEmbeddingModels() {
  const f = $('#settings-form');
  const btn = $('#embedding-models-btn');
  const hint = $('#embedding-hint');
  const draftBase = f.elements.embeddingBaseUrl.value.trim() || f.elements.baseUrl.value.trim();
  hint.classList.remove('err');
  hint.textContent = '拉取中…';
  btn.disabled = true;
  btn.textContent = '拉取中…';
  try {
    const body = {
      provider: f.elements.provider.value,
      baseUrl: draftBase,
      types: ['embedding'],
      target: 'embedding',
    };
    const key = f.elements.embeddingApiKey.value.trim() || f.elements.apiKey.value.trim();
    if (key) body.apiKey = key;
    try { body.headers = parseHeaderText(f.elements.headers.value); } catch { /* 让服务端报错 */ }
    const out = await api('/api/models', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const items = out.items ?? [];
    $('#embedding-model-options').replaceChildren(...items.map((m) => el('option', { value: m.id, label: m.label })));
    if (!f.elements.embeddingModel.value.trim() && items.length) f.elements.embeddingModel.value = items[0].id;
    const withApi = items.find((m) => m.apiBase);
    if (withApi && !f.elements.embeddingBaseUrl.value.trim()) {
      f.elements.embeddingBaseUrl.value = withApi.apiBase.replace(/\/embeddings$/i, '');
    }
    hint.textContent = items.length
      ? `拿到 ${items.length} 个向量模型：${items.slice(0, 3).map((m) => m.id).join('、')}${items.length > 3 ? ' …' : ''}`
      : '网关没报 embedding 类型；这家可能不支持向量模型，或需要在地址栏直接填 embedding 端点。';
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally {
    btn.disabled = false;
    btn.textContent = '拉取列表';
  }
}

/** 拉 decision 类型模型（这类模型的 output 是 decision，只能走 systemone）。 */
async function fetchDecisionModels() {
  const f = $('#settings-form');
  const btn = $('#decision-models-btn');
  const hint = $('#decision-hint');
  hint.classList.remove('err');
  hint.textContent = '拉取中…';
  btn.disabled = true;
  btn.textContent = '拉取中…';
  try {
    const body = {
      provider: f.elements.provider.value,
      baseUrl: f.elements.baseUrl.value.trim(),
      types: ['decision'],
    };
    const key = f.elements.decisionApiKey.value.trim() || f.elements.apiKey.value.trim();
    if (key) body.apiKey = key;
    try { body.headers = parseHeaderText(f.elements.headers.value); } catch { /* 让服务端报错 */ }
    const out = await api('/api/models', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const items = out.items ?? [];
    $('#decision-model-options').replaceChildren(...items.map((m) => el('option', { value: m.id, label: m.label })));
    if (!f.elements.decisionModel.value.trim() && items.length) f.elements.decisionModel.value = items[0].id;
    const withApi = items.find((m) => m.apiBase);
    if (withApi && !f.elements.decisionBaseUrl.value.trim()) {
      f.elements.decisionBaseUrl.value = withApi.apiBase;
    }
    hint.textContent = items.length
      ? `拿到 ${items.length} 个决策模型：${items.slice(0, 3).map((m) => m.id).join('、')}`
      : '网关没报 decision 类型；可以改用「聊天模型判 JSON」模式。';
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally {
    btn.disabled = false;
    btn.textContent = '拉取列表';
  }
}

async function testEmbedding() {
  const f = $('#settings-form');
  const hint = $('#embedding-hint');
  const btn = $('#embedding-test-btn');
  hint.classList.remove('err');
  hint.textContent = '请求中…';
  btn.disabled = true;
  try {
    const body = {
      model: f.elements.embeddingModel.value.trim(),
      baseUrl: f.elements.embeddingBaseUrl.value.trim() || f.elements.baseUrl.value.trim(),
    };
    const key = f.elements.embeddingApiKey.value.trim() || f.elements.apiKey.value.trim();
    if (key) body.apiKey = key;
    try { body.headers = parseHeaderText(f.elements.headers.value); } catch { /* 服务端报错 */ }
    const out = await api('/api/embeddings/test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    hint.textContent = `通了：${out.model} · ${out.dim} 维 · ${out.ms}ms · 钥匙 vs 门锁 ${out.similarity.keyVsLock}`;
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally { btn.disabled = false; }
}

async function testDecision() {
  const f = $('#settings-form');
  const hint = $('#decision-hint');
  const btn = $('#decision-test-btn');
  hint.classList.remove('err');
  hint.textContent = '请求中…';
  btn.disabled = true;
  try {
    const body = {
      model: f.elements.decisionModel.value.trim(),
      baseUrl: f.elements.decisionBaseUrl.value.trim(),
      mode: f.elements.decisionMode.value,
    };
    const key = f.elements.decisionApiKey.value.trim() || f.elements.apiKey.value.trim();
    if (key) body.apiKey = key;
    const out = await api('/api/decision/test', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const a = out.answers ?? {};
    hint.textContent = `通了：need_memory=${a.need_memory?.probability?.toFixed(2) ?? '?'} · ooc=${a.ooc?.probability?.toFixed(2) ?? '?'} · intent=${a.intent?.value ?? '?'}`;
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally { btn.disabled = false; }
}

async function reindexVector() {
  const hint = $('#embedding-hint');
  const btn = $('#vector-reindex-btn');
  if (!state.chatId) { hint.textContent = '先打开一个会话，再重建它的索引。'; return; }
  hint.classList.remove('err');
  hint.textContent = '重建中…';
  btn.disabled = true;
  try {
    const out = await api('/api/vector/reindex', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: state.chatId, force: true }),
    });
    hint.textContent = `已索引 ${out.indexed} 条消息 / ${out.memIndexed} 条记忆 / ${out.loreIndexed ?? 0} 条世界书；还差 ${out.remaining} 条。`;
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally { btn.disabled = false; }
}

async function pruneVectorModels() {
  const hint = $('#embedding-hint');
  const btn = $('#vector-prune-btn');
  hint.classList.remove('err');
  hint.textContent = '清理中…';
  btn.disabled = true;
  try {
    const out = await api('/api/vector/prune', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    hint.textContent = out.deleted
      ? `已清理 ${out.deleted} 条旧模型索引（保留 ${out.keepModel}）。`
      : `没有需要清理的旧模型索引（当前 ${out.keepModel}）。`;
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally { btn.disabled = false; }
}

async function restoreBackupFile(file) {
  if (!file) return;
  const ok = await askConfirm(
    `将使用「${file.name}」覆盖当前数据库与立绘（仅当备份内含设置时才覆盖设置）。确定继续恢复吗？`,
    { title: '恢复完整备份', okText: '确认恢复', danger: true },
  );
  if (!ok) return;
  const hint = $('#backup-hint');
  if (hint) { hint.classList.remove('err'); hint.textContent = '恢复中…'; }
  try {
    const out = await api('/api/backup/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    const r = out.restored ?? {};
    if (hint) hint.textContent = `已恢复：${r.characters ?? 0} 张卡 / ${r.chats ?? 0} 个会话 / ${r.messages ?? 0} 条消息 / ${r.assets ?? 0} 个资源。`;
    say('备份恢复成功');
    await loadList();
    if (state.chatId) await showChat(state.chatId);
    else if (state.openId) await openCard(state.openId);
    else await renderRecent();
  } catch (err) {
    if (hint) { hint.classList.add('err'); hint.textContent = err.message; }
    say(`恢复失败：${err.message}`, true);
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

  // M11：两个可选子系统
  patch.embedding = !!f.elements.embedding.checked;
  patch.embeddingModel = f.elements.embeddingModel.value.trim();
  patch.embeddingBaseUrl = f.elements.embeddingBaseUrl.value.trim();
  patch.embeddingBatch = num('embeddingBatch');
  const embKey = f.elements.embeddingApiKey.value.trim();
  if (embKey) patch.embeddingApiKey = embKey;
  patch.decision = !!f.elements.decision.checked;
  patch.decisionModel = f.elements.decisionModel.value.trim();
  patch.decisionBaseUrl = f.elements.decisionBaseUrl.value.trim();
  patch.decisionMode = f.elements.decisionMode.value;
  const decKey = f.elements.decisionApiKey.value.trim();
  if (decKey) patch.decisionApiKey = decKey;

  // Batch 2：KV-Cache 优化与辅助小模型路由
  if (f.elements.promptCacheMode) patch.promptCacheMode = f.elements.promptCacheMode.value;
  if (f.elements.auxModel) patch.auxModel = f.elements.auxModel.value.trim();
  if (f.elements.auxProvider) patch.auxProvider = f.elements.auxProvider.value;
  if (f.elements.auxBaseUrl) patch.auxBaseUrl = f.elements.auxBaseUrl.value.trim();
  const auxKey = f.elements.auxApiKey?.value.trim() ?? '';
  if (auxKey) patch.auxApiKey = auxKey;

  // M13/M14：一行式正则规则（支持 [phase|scope/flags] 前缀，保留作用域与标志）
  patch.regexRules = f.elements.regexRules.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  // M15：多模态 / 重试 / 生图 / 翻译 / TTS
  if (f.elements.visionMode) patch.visionMode = f.elements.visionMode.value;
  if (f.elements.retryOnFailure) patch.retryOnFailure = !!f.elements.retryOnFailure.checked;
  if (f.elements.imageProvider) patch.imageProvider = f.elements.imageProvider.value;
  if (f.elements.imageModel) patch.imageModel = f.elements.imageModel.value.trim();
  if (f.elements.imageBaseUrl) patch.imageBaseUrl = f.elements.imageBaseUrl.value.trim();
  const imgKey = f.elements.imageApiKey?.value.trim() ?? '';
  if (imgKey) patch.imageApiKey = imgKey;
  if (f.elements.translateTargetLang) patch.translateTargetLang = f.elements.translateTargetLang.value.trim() || 'zh-CN';
  if (f.elements.translateModel) patch.translateModel = f.elements.translateModel.value.trim();
  if (f.elements.translateBaseUrl) patch.translateBaseUrl = f.elements.translateBaseUrl.value.trim();
  const trKey = f.elements.translateApiKey?.value.trim() ?? '';
  if (trKey) patch.translateApiKey = trKey;
  if (f.elements.ttsProvider) patch.ttsProvider = f.elements.ttsProvider.value;
  if (f.elements.ttsVoice) patch.ttsVoice = f.elements.ttsVoice.value.trim();
  if (f.elements.ttsSpeed) patch.ttsSpeed = Number(f.elements.ttsSpeed.value) || 1;
  if (f.elements.ttsBaseUrl) patch.ttsBaseUrl = f.elements.ttsBaseUrl.value.trim();
  const ttsKey = f.elements.ttsApiKey?.value.trim() ?? '';
  if (ttsKey) patch.ttsApiKey = ttsKey;
  if (f.elements.ttsReadMode) patch.ttsReadMode = f.elements.ttsReadMode.value;
  if (f.elements.ttsSkipCode) patch.ttsSkipCode = !!f.elements.ttsSkipCode.checked;
  if (f.elements.ttsSkipTags) patch.ttsSkipTags = !!f.elements.ttsSkipTags.checked;
  if (f.elements.ttsAutoPlay) patch.ttsAutoPlay = !!f.elements.ttsAutoPlay.checked;

  try {
    const saved = await api('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    state.appSettings = saved;
    $('#settings-dialog').close();
    say('已保存');
    if (saved?.notes?.length) setTimeout(() => say(saved.notes[0], true), 400);
    if (state.chatId) updateMeta(state.chat ?? {});
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 内嵌拉卡工作台（三平台在线直拉 / 云端会话 / 记录提卡 & 向导）
const pullHubState = {
  tab: 'pull',
  auth: null,
  cloudPage: 1,
};

function switchHubTab(tab = 'pull') {
  const active = tab === 'cloud' ? 'cloud' : tab === 'derive' ? 'derive' : 'pull';
  pullHubState.tab = active;
  for (const name of ['pull', 'cloud', 'derive']) {
    const on = name === active;
    $(`#hub-tab-${name}`)?.setAttribute('aria-pressed', on ? 'true' : 'false');
    const pane = $(`#hub-pane-${name}`);
    if (pane) pane.hidden = !on;
  }
}

async function refreshPlatformAuth() {
  try {
    const status = await api('/api/platform-auth');
    pullHubState.auth = status;
    const names = { caveduck: 'Caveduck', eden: 'Eden', dzmm: 'DZMM' };
    const summary = $('#pull-auth-summary');
    if (summary) {
      summary.replaceChildren(...['caveduck', 'eden', 'dzmm'].map((p) => {
        const st = status[p] ?? {};
        const badgeText = st.hasAuth
          ? `${names[p]} 已绑定(${st.maskedCookie || st.maskedToken})`
          : `${names[p]} 仅公开模式`;
        return el('button', {
          type: 'button',
          class: `chip`,
          'aria-pressed': st.hasAuth ? 'true' : 'false',
          text: badgeText,
          onclick: () => switchHubTab('cloud'),
        });
      }));
    }
    for (const p of ['caveduck', 'eden', 'dzmm']) {
      const st = status[p] ?? {};
      const badge = $(`#auth-badge-${p}`);
      const input = $(`#auth-in-${p}`);
      if (badge) {
        badge.textContent = st.hasAuth ? `已绑定（${st.maskedCookie || st.maskedToken}）` : '未绑定';
        badge.className = `pill${st.hasAuth ? ' warn' : ''}`;
      }
      if (input && !input.value) {
        input.placeholder = st.hasAuth ? `${st.maskedCookie || st.maskedToken}（已保存在本机，留空不改）` : input.placeholder;
      }
    }
    updatePullAuthHint();
  } catch { /* 静默 */ }
}

function updatePullAuthHint() {
  const hint = $('#pull-auth-hint');
  if (!hint || !pullHubState.auth) return;
  const plat = $('#pull-platform')?.value ?? 'auto';
  const target = $('#pull-target')?.value ?? '';
  let guess = plat.startsWith('caveduck') ? 'caveduck'
    : plat.startsWith('eden') ? 'eden'
    : plat.startsWith('dzmm') ? 'dzmm'
    : /caveduck/i.test(target) ? 'caveduck'
    : /eden/i.test(target) ? 'eden'
    : /dzmm|lumivale/i.test(target) ? 'dzmm' : '';
  if (guess && pullHubState.auth[guess]?.hasAuth) {
    hint.textContent = `已检测到本机保存的 ${guess.toUpperCase()} 凭据（${pullHubState.auth[guess].maskedCookie || pullHubState.auth[guess].maskedToken}），留空即可自动复用。`;
  } else {
    hint.textContent = '公开作品无需填写；个人会话或 DZMM 可在此填入，或切到「我的云端会话与账号绑定」一次保存长期复用。';
  }
}

async function savePlatformCredential(platform, { clear = false } = {}) {
  const input = $(`#auth-in-${platform}`);
  const raw = clear ? '' : (input?.value ?? '').trim();
  if (!clear && !raw) { say('先输入对应平台的 Cookie 或 Token', true); return; }
  const isJwt = raw && !raw.includes('=') && (raw.includes('.') || platform === 'dzmm');
  try {
    await api('/api/platform-auth', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(clear
        ? { platform, clear: true }
        : { platform, cookie: isJwt ? '' : raw, token: isJwt ? raw : '' }),
    });
    if (input) input.value = '';
    await refreshPlatformAuth();
    say(clear ? `已清除 ${platform} 本机凭据` : `已保存 ${platform} 凭据至本机`);
  } catch (err) { say(err.message, true); }
}

async function refreshCloudSessions(page = 1) {
  const plat = $('#cloud-platform')?.value || 'caveduck';
  const list = $('#cloud-session-list');
  const statusEl = $('#cloud-status');
  const btn = $('#cloud-refresh-btn');
  if (!list || !statusEl) return;
  btn.disabled = true;
  statusEl.textContent = '正在从平台读取最近会话列表…';
  try {
    const out = await api('/api/platform/recent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: plat, page }),
    });
    pullHubState.cloudPage = out.page ?? page;
    const items = out.items ?? [];
    $('#cloud-prev-btn').hidden = plat !== 'caveduck' || pullHubState.cloudPage <= 1;
    $('#cloud-next-btn').hidden = plat !== 'caveduck' || items.length < 10;
    statusEl.textContent = out.note || `已拉取 ${items.length} 条（第 ${pullHubState.cloudPage} 页）`;
    if (!items.length) {
      list.replaceChildren(el('p', { class: 'dim small', text: out.note || '这个账号下暂时没有最近会话记录。' }));
      return;
    }
    list.replaceChildren(...items.map((it) => {
      const publicTarget = it.platform === 'caveduck'
        ? (it.characterId ? `caveduck:${it.characterId}` : '')
        : (it.workId ? `eden:${it.workId}` : '');
      const privateTarget = it.platform === 'caveduck'
        ? (it.sessionId ? `caveduck-session:${it.sessionId}` : '')
        : (it.sessionId ? `eden-conv:${it.sessionId}` : '');
      const quickPull = async (tgt, createChat = false) => {
        if (!tgt) return;
        $('#pull-target').value = tgt;
        $('#pull-platform').value = 'auto';
        if (createChat) return runPull({ save: true, createChat: true });
        switchHubTab('pull');
        return runPull({ save: false });
      };
      return el('div', { class: 'cloud-item' },
        el('div', { class: 'cloud-item-meta' },
          el('div', { class: 'row' },
            el('strong', { class: 'small', text: it.title || '未命名' }),
            it.hasWidget ? el('span', { class: 'pill warn', text: '带状态栏' }) : null),
          it.preview ? el('span', { class: 'dim tiny', text: it.preview }) : null),
        el('div', { class: 'row' },
          publicTarget ? el('button', {
            type: 'button', class: 'btn tiny', text: it.platform === 'caveduck' ? '预览公开卡' : '预览作品',
            onclick: () => quickPull(publicTarget, false),
          }) : null,
          privateTarget ? el('button', {
            type: 'button', class: 'btn tiny', text: it.platform === 'caveduck' ? '提取 debug 设定' : '提取完整会话',
            onclick: () => quickPull(privateTarget, false),
          }) : null,
          (privateTarget || publicTarget) ? el('button', {
            type: 'button', class: 'btn tiny primary', text: '一键入库开聊',
            onclick: () => quickPull(privateTarget || publicTarget, true),
          }) : null));
    }));
  } catch (err) {
    statusEl.textContent = err.message;
    say(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

function renderRichPullPreview(out) {
  const box = $('#pull-rich-preview');
  const meta = $('#pull-preview-meta');
  if (!box) return;
  const cardData = out.card?.data ?? {};
  const filled = (out.stats ?? []).filter((s) => s.filled).length;
  if (meta) meta.textContent = `${out.platform} · ${out.sourceFormat}${out.authSource === 'saved' ? ' · 复用本机凭据' : ''}`;

  const media = out.media ?? out.card?.data?.extensions?.caveduck?.media ?? null;
  const cover = coverNode(media, { className: 'rich-cover', playVideo: true, fallbackUrl: out.avatarUrl })
    ?? el('div', { class: 'rich-cover', style: 'display:grid;place-items:center;font-size:24px;font-weight:700', text: (cardData.name || '?').slice(0, 1) });

  const mediaCount = (media?.album?.length || 0)
    || ((media?.cover ? 1 : 0) + (media?.expressions?.length || 0) + (media?.inline?.length || 0) + (media?.prologues?.length || 0));

  const statsChips = el('div', { class: 'chips wrap' },
    el('span', { class: 'pill warn', text: out.platform }),
    el('span', { class: 'pill', text: `12段 ${filled}/12` }),
    el('span', { class: 'pill', text: `世界书 ${out.loreCount} 条` }),
    el('span', { class: 'pill', text: `开场白 ${1 + (out.greetingCount ?? 0)} 个` }),
    mediaCount > 0 ? el('span', { class: 'pill', text: `画廊/立绘 ${mediaCount} 张` }) : null,
    out.jsxComponents?.length ? el('span', { class: 'pill warn', text: `JSX 组件 ${out.jsxComponents.length} 个` }) : null,
    out.recommendedPersonas?.length ? el('span', { class: 'pill', text: `推荐人设 ${out.recommendedPersonas.length}` }) : null,
  );

  const previewThumbs = [
    ...(media?.expressions ?? []).map((e) => e?.thumb?.url || e?.poster?.url || e?.static?.url).filter(Boolean),
    ...(media?.inline ?? []).map((x) => x?.localUrl || x?.url).filter(Boolean),
  ].slice(0, 12);

  const nodes = [
    el('div', { class: 'rich-head' },
      cover,
      el('div', { class: 'derive-pane' },
        el('h3', { text: cardData.name || '未命名角色' }),
        statsChips,
        cardData.tags?.length ? el('div', { class: 'chips wrap' }, ...cardData.tags.slice(0, 8).map((t) => el('span', { class: 'chip', text: t }))) : null)),
  ];

  if (previewThumbs.length) {
    nodes.push(el('div', { class: 'album-strip preview' }, ...previewThumbs.map((u) => el('div', { class: 'album-thumb' }, el('img', { src: u, alt: '', loading: 'lazy' })))));
  }

  if (out.warnings?.length) {
    nodes.push(el('div', { class: 'notice warn', style: 'margin:0', text: out.warnings.join('\n') }));
  }
  if (cardData.description) {
    nodes.push(el('div', {}, el('strong', { class: 'tiny dim', text: '核心设定预览' }), el('div', { class: 'rich-box', text: cardData.description.slice(0, 800) })));
  }
  if (cardData.first_mes) {
    nodes.push(el('div', {}, el('strong', { class: 'tiny dim', text: `主开场白${out.greetingCount ? `（另含 ${out.greetingCount} 条备选）` : ''}` }), el('div', { class: 'rich-box', text: cardData.first_mes.slice(0, 600) })));
  }
  if (out.jsxComponents?.length) {
    nodes.push(el('div', {}, el('strong', { class: 'tiny dim', text: 'Eden JSX 组件签名' }), el('div', { class: 'rich-box mono', text: out.jsxComponents.map((c) => `${c.name} (${c.triggerMode}): ${c.exampleTag}`).join('\n') })));
  }
  if (out.recommendedPersonas?.length) {
    nodes.push(el('div', {}, el('strong', { class: 'tiny dim', text: '推荐玩家人设（入库可自动导入）' }), el('div', { class: 'rich-box', text: out.recommendedPersonas.map((p) => `${p.name}：${p.persona?.description ?? ''}`).join('\n\n') })));
  }
  box.replaceChildren(...nodes);
}

async function openPullHub({ tab = 'pull', target = '', platform = '' } = {}) {
  switchHubTab(tab);
  if (target) $('#pull-target').value = target;
  if (platform) $('#pull-platform').value = platform;
  showView('pull', '三平台拉卡中心');
  await refreshPlatformAuth();
  if (tab === 'cloud' && !$('#cloud-session-list')?.children.length) {
    const plat = $('#cloud-platform')?.value || 'caveduck';
    if (pullHubState.auth?.[plat]?.hasAuth) refreshCloudSessions(1).catch(() => {});
  }
}

/** 站内搜卡：Caveduck 搜索 / 热门，点结果直接填进拉取框。 */
async function searchCaveduck({ popular = false } = {}) {
  const q = $('#cd-search-q').value.trim();
  const box = $('#cd-search-results');
  const hint = $('#cd-search-hint');
  const btn = popular ? $('#cd-popular-btn') : $('#cd-search-btn');
  hint.classList.remove('err');
  hint.textContent = popular ? '拉取热门…' : '搜索中…';
  btn.disabled = true;
  try {
    const out = await api(popular ? '/api/platform/browse' : '/api/platform/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(popular
        ? { view: 'popular', page: 1, pageSize: 18 }
        : { q, page: 1, pageSize: 18 }),
    });
    const items = out.items ?? [];
    box.hidden = items.length === 0;
    box.replaceChildren(...items.map((it) => el('button', {
      class: 'chip',
      type: 'button',
      text: it.name || it.characterId,
      title: (it.tags ?? []).join(' / '),
      onclick: () => {
        $('#pull-target').value = `caveduck:${it.characterId}`;
        $('#pull-platform').value = 'caveduck';
        hint.textContent = `已填入：${it.name}`;
        runPull({ save: false });
      },
    })));
    hint.textContent = items.length
      ? `找到 ${out.total ?? items.length} 个，点一个直接预览`
      : '没有结果。换个关键词，或点「热门」看看。';
  } catch (err) {
    hint.textContent = err.message;
    hint.classList.add('err');
  } finally {
    btn.disabled = false;
  }
}

async function runPull({ save = false, createChat = false } = {}) {
  const target = $('#pull-target').value.trim();
  if (!target) { say('先填入三平台链接或角色/会话 UUID', true); return; }
  const auth = $('#pull-auth').value.trim();
  const isJwt = auth && !auth.includes('=') && auth.includes('.');
  const btn = createChat ? $('#pull-chat-btn') : save ? $('#pull-save-btn') : $('#pull-preview-btn');
  btn.disabled = true;
  $('#pull-status').textContent = '拉取与解析中…';
  try {
    const out = await api('/api/characters/pull', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target,
        platform: $('#pull-platform').value,
        cookie: isJwt ? '' : auth,
        token: isJwt ? auth : '',
        name: $('#pull-name').value.trim(),
        presetId: $('#pull-preset').value || undefined,
        useLlm: $('#pull-llm').checked ? 'auto' : 'never',
        importPersona: $('#pull-persona').checked,
        prefill: $('#pull-prefill').checked,
        withLogs: $('#pull-logs')?.checked === true,
        save: save || createChat,
        createChat,
      }),
    });
    if ((save || createChat) && out.character) {
      await loadList();
      const extra = out.importedPersonas?.length ? `（已导入 ${out.importedPersonas.length} 个推荐人设）` : '';
      say(`已拉取入库：${out.character.name}${extra}`);
      if (out.logImport?.error) {
        setTimeout(() => say(`历史对话没搬成：${out.logImport.error}`, true), 400);
      } else if (out.logImport?.messages) {
        setTimeout(() => say(`已搬入 ${out.logImport.turns} 轮对话（${out.logImport.messages} 条消息）`), 400);
      }
      if (createChat && out.chat) {
        location.hash = `#/chat/${encodeURIComponent(out.chat.id)}`;
      } else {
        location.hash = `#/edit/${encodeURIComponent(out.character.id)}`;
      }
      return;
    }
    renderRichPullPreview(out);
    $('#pull-status').textContent = `预览完成（${out.platform}）`;
  } catch (err) {
    $('#pull-status').textContent = '';
    say(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function runDerive({ save = false, createChat = false } = {}) {
  const text = $('#derive-text').value;
  if (!text.trim()) { say('先粘贴或选一个记录/JSON文件', true); return; }
  const btn = createChat ? $('#derive-chat-btn') : save ? $('#derive-save-btn') : $('#derive-preview-btn');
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
        save: save || createChat,
      }),
    });
    if ((save || createChat) && out.character) {
      await loadList();
      say(`已提卡入库：${out.character.name}`);
      if (createChat) {
        const c = await api('/api/chats', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ characterId: out.character.id }),
        });
        location.hash = `#/chat/${encodeURIComponent(c.id)}`;
      } else {
        location.hash = `#/edit/${encodeURIComponent(out.character.id)}`;
      }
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

async function runWizard({ useLlm = false, createChat = false } = {}) {
  const name = $('#wiz-name').value.trim();
  const concept = $('#wiz-concept').value.trim();
  const presetId = $('#wiz-preset').value;
  if (useLlm && !concept && !name) { say('写一句角色名字或构思', true); return; }
  const btn = createChat ? $('#wiz-chat-btn') : useLlm ? $('#wiz-ai-btn') : $('#wiz-blank-btn');
  btn.disabled = true;
  try {
    const out = await api('/api/characters/wizard', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, concept, presetId, useLlm, save: true }),
    });
    await loadList();
    say(`已建卡：${out.character?.name ?? '未命名'}`);
    if (out.warnings?.length) setTimeout(() => say(out.warnings[0], true), 500);
    if (out.character) {
      if (createChat) {
        const c = await api('/api/chats', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ characterId: out.character.id }),
        });
        location.hash = `#/chat/${encodeURIComponent(c.id)}`;
      } else {
        location.hash = `#/edit/${encodeURIComponent(out.character.id)}`;
      }
    }
  } catch (err) {
    say(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

// ---------- 玩家人设（Persona）管理 ----------
let editingPersonaId = null;

function resetPersonaForm() {
  editingPersonaId = null;
  $('#p-name').value = '';
  $('#p-appearance').value = '';
  $('#p-personality').value = '';
  $('#p-desc').value = '';
  $('#p-default').checked = false;
  $('#persona-editing').textContent = '新建人设';
}

function loadPersonaToForm(p) {
  editingPersonaId = p.id;
  $('#p-name').value = p.name ?? '';
  $('#p-appearance').value = p.persona?.appearance ?? '';
  $('#p-personality').value = p.persona?.personality ?? '';
  $('#p-desc').value = p.persona?.description || p.persona?.origin || '';
  $('#p-default').checked = !!p.is_default;
  $('#persona-editing').textContent = `正在编辑：${p.name || '未命名'}`;
}

async function refreshPersonals() {
  const { items = [] } = await api('/api/personals');
  const box = $('#persona-list');
  if (!items.length) {
    box.replaceChildren(el('div', { class: 'mem-empty', text: '还没有玩家人设。填下面表单新建，或在三平台拉取时勾选导入推荐人设。' }));
    return items;
  }
  box.replaceChildren(...items.map((p) => {
    const summary = [p.name || '未命名', p.persona?.appearance, p.persona?.personality, p.persona?.description]
      .filter(Boolean).join(' · ');
    return el('div', { class: `mem-item${p.is_default ? ' pinned' : ''}` },
      el('span', { class: 'mem-kind', text: p.is_default ? '默认人设' : '玩家人设' }),
      el('span', { class: 'mem-text', text: summary, title: summary }),
      el('button', { class: 'btn tiny', type: 'button', text: '编辑', onclick: () => loadPersonaToForm(p) }),
      !p.is_default ? el('button', {
        class: 'btn tiny',
        type: 'button',
        text: '设默认',
        onclick: async () => {
          try {
            await api(`/api/personals/${encodeURIComponent(p.id)}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ isDefault: true }),
            });
            await refreshPersonals();
            say(`已将「${p.name}」设为默认人设`);
          } catch (err) { say(err.message, true); }
        },
      }) : null,
      el('button', {
        class: 'btn tiny danger-ghost',
        type: 'button',
        text: '删除',
        onclick: async () => {
          try {
            await api(`/api/personals/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
            if (editingPersonaId === p.id) resetPersonaForm();
            await refreshPersonals();
            say('人设已删除');
          } catch (err) { say(err.message, true); }
        },
      }));
  }));
  return items;
}

async function openPersonaDialog() {
  try {
    resetPersonaForm();
    await refreshPersonals();
    $('#persona-dialog').showModal();
  } catch (err) { say(err.message, true); }
}

async function savePersona() {
  const name = $('#p-name').value.trim();
  const payload = {
    name: name || '玩家',
    isDefault: $('#p-default').checked,
    persona: {
      appearance: $('#p-appearance').value.trim(),
      personality: $('#p-personality').value.trim(),
      description: $('#p-desc').value.trim(),
    },
  };
  try {
    if (editingPersonaId) {
      await api(`/api/personals/${encodeURIComponent(editingPersonaId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      say('人设已更新');
    } else {
      await api('/api/personals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      say('已保存新人设');
    }
    resetPersonaForm();
    await refreshPersonals();
    if (state.chatId) await refreshChat();
  } catch (err) { say(err.message, true); }
}

// ---------- 共享世界观与世界书（Worlds）管理 ----------
const worldModal = { items: [], activeId: null, entries: [] };

function renderWorldEntries() {
  const box = $('#world-entries');
  if (!worldModal.entries.length) {
    box.replaceChildren(el('div', { class: 'mem-empty', text: '还没有世界书词条。点上方「+ 新增词条」写入关键词触发条目或常驻设定。' }));
    return;
  }
  box.replaceChildren(...worldModal.entries.map((entry, idx) => {
    const nameIn = el('input', { type: 'text', value: entry.name ?? '', placeholder: '词条名称' });
    nameIn.addEventListener('input', () => { entry.name = nameIn.value; });

    const keysIn = el('input', { type: 'text', value: Array.isArray(entry.keys) ? entry.keys.join(', ') : '', placeholder: '关键词，逗号分隔' });
    keysIn.addEventListener('input', () => {
      entry.keys = keysIn.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    });

    const constCb = el('input', { type: 'checkbox' });
    constCb.checked = !!entry.constant;
    constCb.addEventListener('change', () => { entry.constant = constCb.checked; });

    const contentTa = el('textarea', { rows: '2', class: 'mono', placeholder: '命中关键词后注入世界设定…' });
    contentTa.value = entry.content ?? '';
    contentTa.addEventListener('input', () => { entry.content = contentTa.value; });

    return el('div', { class: 'entry-card' },
      el('div', { class: 'entry-head' },
        el('span', { class: 'small', text: `共享词条 #${idx + 1}` }),
        el('div', { class: 'row' },
          el('label', { class: 'field check' }, constCb, el('span', { text: '常驻 (Always)' })),
          el('button', {
            type: 'button',
            class: 'btn tiny danger-ghost',
            text: '删除',
            onclick: () => { worldModal.entries.splice(idx, 1); renderWorldEntries(); },
          }))),
      el('div', { class: 'grid2' },
        el('label', { class: 'field' }, el('span', { text: '名称' }), nameIn),
        el('label', { class: 'field' }, el('span', { text: '触发关键词' }), keysIn)),
      el('label', { class: 'field' }, el('span', { text: '设定正文' }), contentTa));
  }));
}

function selectWorldInModal(id) {
  const w = worldModal.items.find((x) => x.id === id) ?? null;
  worldModal.activeId = w?.id ?? null;
  $('#world-select').value = worldModal.activeId ?? '';
  $('#world-name').value = w?.name ?? '';
  $('#world-desc').value = w?.description ?? '';
  worldModal.entries = Array.isArray(w?.lorebook?.entries)
    ? w.lorebook.entries.map((e) => ({ ...e, keys: Array.isArray(e.keys) ? [...e.keys] : [] }))
    : [];
  $('#world-del').disabled = !worldModal.activeId;
  renderWorldEntries();
}

async function refreshWorldsModal(preferredId = null) {
  const { items = [] } = await api('/api/worlds');
  worldModal.items = items;
  const sel = $('#world-select');
  if (!items.length) {
    sel.replaceChildren(el('option', { value: '', text: '（暂无共享世界，填写下方新建）' }));
    selectWorldInModal(null);
    return;
  }
  sel.replaceChildren(...items.map((w) => el('option', {
    value: w.id,
    text: `${w.name || '未命名世界'}（${w.lorebook?.entries?.length ?? 0} 条）`,
  })));
  const targetId = (preferredId && items.some((x) => x.id === preferredId)) ? preferredId : items[0].id;
  selectWorldInModal(targetId);
}

async function openWorldDialog(preferredId = null) {
  try {
    await refreshWorldsModal(preferredId);
    $('#world-dialog').showModal();
  } catch (err) { say(err.message, true); }
}

async function saveWorldModal() {
  const name = $('#world-name').value.trim();
  if (!name) { say('请先填写世界名称', true); return; }
  const payload = {
    name,
    description: $('#world-desc').value.trim(),
    lorebook: {
      entries: worldModal.entries
        .map((e, idx) => ({ ...e, id: idx + 1, enabled: e.enabled !== false }))
        .filter((e) => String(e.content ?? '').trim()),
    },
  };
  try {
    let saved;
    if (worldModal.activeId) {
      saved = await api(`/api/worlds/${encodeURIComponent(worldModal.activeId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      say(`已保存世界观：${saved.name}`);
    } else {
      saved = await api('/api/worlds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      say(`已新建世界观：${saved.name}`);
    }
    await refreshWorldsModal(saved.id);
    if (location.hash.startsWith('#/edit/') && editor.id) await openEditor(editor.id);
    if (state.chatId) await refreshChat();
  } catch (err) { say(err.message, true); }
}

async function deleteWorldModal() {
  if (!worldModal.activeId) return;
  if (!await askConfirm('确认删除当前共享世界观？已绑定的角色将自动解除关联。', { title: '删除世界观', okText: '删除', danger: true })) return;
  try {
    await api(`/api/worlds/${encodeURIComponent(worldModal.activeId)}`, { method: 'DELETE' });
    await refreshWorldsModal(null);
    if (location.hash.startsWith('#/edit/') && editor.id) await openEditor(editor.id);
    say('世界观已删除');
  } catch (err) { say(err.message, true); }
}

const REASONING_HIDE_KEY = 'caveduck-hide-reasoning';
function isReasoningHidden() {
  try { return localStorage.getItem(REASONING_HIDE_KEY) === '1'; } catch { return false; }
}
function applyReasoningVisibility(hide = isReasoningHidden()) {
  const view = $('#view-chat');
  if (view) view.classList.toggle('hide-reasoning', !!hide);
  const btn = $('#prefs-toggle-reasoning');
  if (btn) btn.textContent = hide ? '显示思考过程' : '隐藏思考过程';
}
function toggleReasoningVisibility() {
  const next = !isReasoningHidden();
  try { localStorage.setItem(REASONING_HIDE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  applyReasoningVisibility(next);
  say(next ? '已隐藏思考过程（仅隐藏展示，不影响模型推理）' : '已恢复显示思考过程');
}
applyReasoningVisibility();

async function openPrefsDialog() {
  if (!state.chatId || !state.chat) return;
  const k = state.chat.knobs ?? {};
  const mIn = $('#pref-model');
  if (mIn) {
    mIn.value = state.chat.settings?.model ?? '';
    $$('.pref-model-chip').forEach((b) => {
      b.onclick = () => { mIn.value = b.dataset.model ?? ''; };
    });
  }
  const mtIn = $('#pref-max-tokens');
  if (mtIn) mtIn.value = state.chat.settings?.maxTokens ?? '';
  const pSel = $('#pref-persona');
  pSel.replaceChildren(el('option', { value: '', text: '（不注入 / 使用默认）' }));
  for (const p of state.chat.personals ?? []) {
    pSel.append(el('option', {
      value: p.id,
      text: `${p.name || '未命名人设'}${(p.isDefault ?? p.is_default) ? '（默认）' : ''}`,
    }));
  }
  pSel.value = state.chat.personalId ?? '';

  const ppSel = $('#pref-prompt-preset');
  if (ppSel) {
    ppSel.replaceChildren(el('option', { value: '', text: '（跟随系统默认）' }));
    try {
      const pp = await api('/api/prompt-presets');
      for (const item of pp.items ?? []) {
        ppSel.append(el('option', { value: item.id, text: `${item.name}${item.builtIn ? '（内置）' : ''}` }));
      }
    } catch { /* ignore */ }
    ppSel.value = state.chat.promptPresetId ?? state.chat.settings?.promptPresetId ?? '';
  }
  if ($('#pref-director-enabled')) $('#pref-director-enabled').checked = !!(state.chat.director?.enabled ?? state.chat.settings?.directorEnabled);
  if ($('#pref-director-pacing')) $('#pref-director-pacing').value = state.chat.director?.pacing ?? state.chat.settings?.directorPacing ?? 'balanced';
  if ($('#pref-tools-enabled')) $('#pref-tools-enabled').checked = !!(state.chat.toolsEnabled ?? state.chat.settings?.toolsEnabled);

  $('#pref-positive-bias').value = k.positiveBiasLevel ?? 'default';
  $('#pref-impersonation').value = k.userImpersonationLevel ?? 'moderate';
  $('#pref-context-relay').value = k.contextRelayMode ?? 'off';
  if ($('#pref-story-booster')) $('#pref-story-booster').checked = !!k.storyBooster;
  if ($('#pref-multi-image')) $('#pref-multi-image').checked = !!k.multiImageReply;
  $('#pref-lorebook-pos').value = state.chat.lorebookPosition ?? 'before_char';
  if ($('#pref-cache-mode')) $('#pref-cache-mode').value = state.chat.promptCacheMode ?? 'off';
  $('#prefs-world').textContent = state.chat.world
    ? `当前关联共享世界观：${state.chat.world.name}（${state.chat.world.loreCount} 条世界书会自动按关键词激活）`
    : '当前角色未绑定共享世界观；仅角色自带 world/character_book 会参与关键词激活。';
  applyReasoningVisibility();
  const statsEl = $('#prefs-stats');
  if (statsEl) {
    statsEl.textContent = '统计加载中…';
    api(`/api/chats/${encodeURIComponent(state.chatId)}/stats`).then((st) => {
      if (!st) { statsEl.textContent = ''; return; }
      statsEl.textContent = `会话统计：共 ${st.messages} 条消息（你 ${st.userMessages} / 角色 ${st.assistantMessages}）· ${st.totalChars} 字 · 陪伴 ${st.activeDays} 天 · 记忆 ${st.memories} 条`;
    }).catch(() => { statsEl.textContent = ''; });
  }
  $('#prefs-dialog').showModal();
}

async function cloneCurrentChat() {
  if (!state.chatId) return;
  try {
    const cloned = await api(`/api/chats/${encodeURIComponent(state.chatId)}/clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    $('#prefs-dialog')?.close();
    say('已克隆为新会话');
    if (cloned?.id) location.hash = `#/chat/${encodeURIComponent(cloned.id)}`;
  } catch (err) { say(`克隆失败：${err.message}`, true); }
}

async function savePrefs() {
  if (!state.chatId) return;
  try {
    const modelVal = ($('#pref-model')?.value ?? '').trim();
    const maxTokVal = ($('#pref-max-tokens')?.value ?? '').trim();
    const updated = await api(`/api/chats/${encodeURIComponent(state.chatId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        personalId: $('#pref-persona').value || null,
        settings: {
          model: modelVal,
          maxTokens: maxTokVal,
          positiveBiasLevel: $('#pref-positive-bias').value,
          userImpersonationLevel: $('#pref-impersonation').value,
          contextRelayMode: $('#pref-context-relay').value,
          storyBooster: !!$('#pref-story-booster')?.checked,
          multiImageReply: !!$('#pref-multi-image')?.checked,
          lorebookPosition: $('#pref-lorebook-pos').value,
          promptCacheMode: $('#pref-cache-mode')?.value ?? 'off',
          promptPresetId: $('#pref-prompt-preset')?.value ?? '',
          directorEnabled: !!$('#pref-director-enabled')?.checked,
          directorPacing: $('#pref-director-pacing')?.value ?? 'balanced',
          toolsEnabled: !!$('#pref-tools-enabled')?.checked,
        },
      }),
    });
    state.chat = updated;
    $('#prefs-dialog').close();
    say('会话偏好与人设已更新');
  } catch (err) { say(err.message, true); }
}

// ---------------------------------------------------------------- 全局会话列表 / 群聊弹窗 / 扩展中心
async function showGlobalChats() {
  showView('chats', '全部会话');
  const charSel = $('#chats-filter-char');
  if (charSel) {
    const prev = charSel.value;
    charSel.replaceChildren(el('option', { value: '', text: '全部角色' }),
      ...state.items.map((c) => el('option', { value: c.id, text: c.name })));
    charSel.value = prev;
  }
  await refreshGlobalChats();
}

async function refreshGlobalChats() {
  const box = $('#chats-global-list');
  if (!box) return;
  const params = new URLSearchParams();
  const q = $('#chats-filter-q')?.value.trim();
  const characterId = $('#chats-filter-char')?.value;
  const kind = $('#chats-filter-kind')?.value;
  const pinned = $('#chats-filter-pinned')?.checked;
  if (q) params.set('q', q);
  if (characterId) params.set('characterId', characterId);
  if (kind) params.set('kind', kind);
  if (pinned) params.set('pinned', '1');
  try {
    const res = await api(`/api/chats?${params.toString()}`);
    const list = res.items ?? [];
    $('#chats-sub').textContent = `当前筛选匹配 ${list.length} 个会话`;
    if (!list.length) {
      box.replaceChildren(el('p', { class: 'dim small', text: '没有符合筛选条件的会话。' }));
      return;
    }
    box.replaceChildren(...list.map((c) => el('div', { class: 'session' },
      el('a', { href: `#/chat/${encodeURIComponent(c.id)}`, style: 'flex:1' },
        el('strong', { text: `${c.pinned ? '📌 ' : ''}${c.isGroup ? '[群聊] ' : ''}${c.title || '新会话'}` }),
        el('div', { class: 'dim tiny', text: `${c.characterName || '角色'} · ${c.messageCount} 条 · ${c.lastMessageBody || c.summary || '暂无消息'}` })),
      el('div', { class: 'row' },
        el('button', {
          type: 'button',
          class: 'btn tiny ghost',
          text: c.pinned ? '取消置顶' : '置顶',
          onclick: async () => {
            await api(`/api/chats/${encodeURIComponent(c.id)}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ pinned: !c.pinned }),
            });
            await refreshGlobalChats();
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn tiny ghost',
          text: '克隆',
          onclick: async () => {
            await api(`/api/chats/${encodeURIComponent(c.id)}/clone`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
            });
            await refreshGlobalChats();
            say('已克隆会话');
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn tiny danger-ghost',
          text: '删除',
          onclick: async () => {
            if (!await askConfirm(`确定删除会话「${c.title}」吗？`, { title: '删除会话', okText: '删除', danger: true })) return;
            await api(`/api/chats/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
            await refreshGlobalChats();
            say('会话已删除');
          },
        })))));
  } catch (err) {
    box.replaceChildren(el('p', { class: 'notice', text: err.message }));
  }
}

let groupModalEditMode = false;
async function openGroupDialog({ edit = false } = {}) {
  await ensureList();
  groupModalEditMode = edit && !!state.chat?.isGroup;
  const dlg = $('#group-dialog');
  if (!dlg) return;
  $('#group-title').textContent = groupModalEditMode ? '管理群成员与模式' : '新建多角色群聊';
  $('#group-create-picker').hidden = groupModalEditMode;
  $('#group-edit-members').hidden = !groupModalEditMode;

  if (groupModalEditMode) {
    const chat = state.chat;
    $('#group-name-in').value = chat.title ?? '';
    $('#group-mode-in').value = chat.groupMode ?? 'natural';
    const existingIds = new Set((chat.members ?? []).map((m) => m.characterId));
    const addSel = $('#group-add-char-sel');
    addSel.replaceChildren(...state.items
      .filter((c) => !existingIds.has(c.id))
      .map((c) => el('option', { value: c.id, text: c.name })));
    $('#group-member-list').replaceChildren(...(chat.members ?? []).map((m) => el('div', { class: 'mem-item flex' },
      el('div', { class: 'row', style: 'justify-content:space-between;width:100%' },
        el('strong', { text: `${m.name}${m.muted ? '（已静音）' : ''}` }),
        el('div', { class: 'row' },
          el('button', {
            type: 'button', class: 'btn tiny', text: m.muted ? '取消静音' : '静音',
            onclick: async () => { await toggleMemberMute(m.characterId, !m.muted); await openGroupDialog({ edit: true }); },
          }),
          el('button', {
            type: 'button', class: 'btn tiny danger-ghost', text: '移出',
            onclick: async () => {
              try {
                state.chat = await api(`/api/chats/${encodeURIComponent(state.chatId)}/members/${encodeURIComponent(m.characterId)}`, { method: 'DELETE' });
                renderGroupBar(state.chat);
                await openGroupDialog({ edit: true });
              } catch (err) { say(err.message, true); }
            },
          }))))));
  } else {
    $('#group-name-in').value = '';
    $('#group-mode-in').value = 'natural';
    $('#group-char-checks').replaceChildren(...state.items.map((c) => el('label', { class: 'field check' },
      el('input', { type: 'checkbox', class: 'group-char-cb', value: c.id }),
      el('span', { text: `${c.name}${c.nickname ? ` (${c.nickname})` : ''}` }))));
  }
  dlg.showModal();
}

async function saveGroupDialog() {
  const title = $('#group-name-in')?.value.trim() ?? '';
  const groupMode = $('#group-mode-in')?.value ?? 'natural';
  if (groupModalEditMode) {
    try {
      state.chat = await api(`/api/chats/${encodeURIComponent(state.chatId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(title ? { title } : {}), groupMode }),
      });
      renderGroupBar(state.chat);
      updateMeta(state.chat);
      $('#chat-character').textContent = `${state.chat.title} (${state.chat.members?.length ?? 0}人)`;
      $('#group-dialog').close();
      say('群聊设置已更新');
    } catch (err) { say(err.message, true); }
    return;
  }

  const ids = $$('.group-char-cb:checked').map((cb) => cb.value);
  if (ids.length < 2) { say('请至少勾选 2 位角色创建群聊', true); return; }
  try {
    const created = await api('/api/chats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterIds: ids, isGroup: true, groupMode, title, greetingIndex: 0 }),
    });
    $('#group-dialog').close();
    location.hash = `#/chat/${encodeURIComponent(created.id)}`;
  } catch (err) { say(err.message, true); }
}

let activeExtTab = 'presets';
function switchExtTab(tab = 'presets') {
  activeExtTab = tab;
  for (const k of ['presets', 'qr', 'mcp', 'plugins']) {
    $(`#ext-tab-${k}`)?.setAttribute('aria-pressed', k === tab ? 'true' : 'false');
    const p = $(`#ext-pane-${k}`);
    if (p) p.hidden = k !== tab;
  }
}

async function openExtensionsDialog(tab = 'presets') {
  switchExtTab(tab);
  await Promise.all([refreshPresetsTab(), refreshQuickRepliesTab(), refreshMcpTab(), refreshPluginsTab()]);
  $('#ext-dialog')?.showModal();
}

async function refreshPresetsTab() {
  const list = $('#preset-list');
  if (!list) return;
  const res = await api('/api/prompt-presets').catch(() => ({ items: [] }));
  list.replaceChildren(...(res.items ?? []).map((p) => el('div', { class: 'mem-item flex' },
    el('div', {},
      el('strong', { text: `${p.name}${p.isDefault ? ' [默认]' : ''}${p.builtIn ? '（内置）' : ''}` }),
      el('div', { class: 'dim tiny', text: p.description || '无说明' })),
    el('div', { class: 'row' },
      ...(!p.builtIn ? [
        el('button', {
          type: 'button', class: 'btn tiny', text: '设为默认',
          onclick: async () => {
            await api(`/api/prompt-presets/${encodeURIComponent(p.id)}`, {
              method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ isDefault: true }),
            });
            await refreshPresetsTab();
            say('已设为默认预设');
          },
        }),
        el('button', {
          type: 'button', class: 'btn tiny danger-ghost', text: '删除',
          onclick: async () => {
            await api(`/api/prompt-presets/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
            await refreshPresetsTab();
          },
        }),
      ] : [])))));
}

async function refreshQuickRepliesTab() {
  const list = $('#qr-list');
  if (!list) return;
  const res = await api('/api/quick-replies').catch(() => ({ items: [] }));
  list.replaceChildren(...(res.items ?? []).map((q) => el('div', { class: 'mem-item flex' },
    el('div', {},
      el('strong', { text: `${q.label}${q.command ? ` (/${q.command})` : ''}${q.autoSend ? ' · 直发' : ''}` }),
      el('div', { class: 'dim tiny', text: q.content })),
    el('button', {
      type: 'button', class: 'btn tiny danger-ghost', text: '删除',
      onclick: async () => {
        await api(`/api/quick-replies/${encodeURIComponent(q.id)}`, { method: 'DELETE' });
        await refreshQuickRepliesTab();
        await refreshQuickRepliesBar();
      },
    }))));
}

async function refreshMcpTab() {
  const s = await api('/api/settings').catch(() => ({}));
  if ($('#ext-tools-enabled')) $('#ext-tools-enabled').checked = !!s.toolsEnabled;
  if ($('#ext-tools-web')) $('#ext-tools-web').checked = !!s.toolsAllowWeb;
  if ($('#ext-mcp-server')) $('#ext-mcp-server').checked = !!s.mcpServerEnabled;
  const tRes = await api('/api/tools').catch(() => ({ items: [] }));
  if ($('#mcp-tools-count')) $('#mcp-tools-count').textContent = `当前可用工具：${(tRes.items ?? []).length} 个`;
  const mRes = await api('/api/mcp/servers').catch(() => ({ items: [] }));
  const box = $('#mcp-list');
  if (!box) return;
  box.replaceChildren(...(mRes.items ?? []).map((m) => el('div', { class: 'mem-item flex' },
    el('div', {},
      el('strong', { text: `${m.name} (${m.transport})` }),
      el('div', { class: 'dim tiny', text: `${m.transport === 'http' ? m.url : `${m.command} ${(m.args ?? []).join(' ')}`} · 已发现 ${(m.tools ?? []).length} 个工具` })),
    el('div', { class: 'row' },
      el('button', {
        type: 'button', class: 'btn tiny', text: '同步工具',
        onclick: async () => {
          try {
            const out = await api(`/api/mcp/servers/${encodeURIComponent(m.id)}/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
            await refreshMcpTab();
            say(`已同步 ${(out.tools ?? []).length} 个工具`);
          } catch (err) { say(`同步失败：${err.message}`, true); }
        },
      }),
      el('button', {
        type: 'button', class: 'btn tiny danger-ghost', text: '删除',
        onclick: async () => {
          await api(`/api/mcp/servers/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
          await refreshMcpTab();
        },
      })))));
}

async function refreshPluginsTab() {
  const res = await api('/api/plugins').catch(() => ({ items: [] }));
  const box = $('#plugin-list');
  if (box) {
    box.replaceChildren(...(res.items ?? []).map((p) => el('div', { class: 'mem-item flex' },
      el('div', {},
        el('strong', { text: `${p.name} v${p.version} ${p.enabled ? '✔' : '（已停用）'}` }),
        el('div', { class: 'dim tiny', text: p.description || '无简介' })),
      el('div', { class: 'row' },
        el('button', {
          type: 'button', class: 'btn tiny', text: '试运行',
          onclick: async () => {
            try {
              const out = await api(`/api/plugins/${encodeURIComponent(p.id)}/test`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: state.chatId }),
              });
              say(`插件正常 · 钩子[${out.hooks.join(',')}] · 日志 ${out.logs.length} 条`);
              await refreshPluginsTab();
            } catch (err) { say(`插件报错：${err.message}`, true); }
          },
        }),
        el('button', {
          type: 'button', class: 'btn tiny', text: p.enabled ? '停用' : '启用',
          onclick: async () => {
            await api(`/api/plugins/${encodeURIComponent(p.id)}`, {
              method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: !p.enabled }),
            });
            await refreshPluginsTab();
          },
        }),
        el('button', {
          type: 'button', class: 'btn tiny danger-ghost', text: '卸载',
          onclick: async () => {
            await api(`/api/plugins/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
            await refreshPluginsTab();
          },
        })))));
  }
  const vRes = await api('/api/variables?scope=global').catch(() => ({ variables: {} }));
  if ($('#vars-preview')) $('#vars-preview').textContent = JSON.stringify(vRes.variables ?? {}, null, 2);
}

// ---------------------------------------------------------------- 事件
$('#import-btn').addEventListener('click', () => fileInput.click());
$('#empty-import')?.addEventListener('click', () => fileInput.click());
$('#empty-derive')?.addEventListener('click', () => { location.hash = '#/pull?tab=derive'; });
$('#hub-tab-pull')?.addEventListener('click', () => switchHubTab('pull'));
$('#hub-tab-cloud')?.addEventListener('click', () => switchHubTab('cloud'));
$('#hub-tab-derive')?.addEventListener('click', () => switchHubTab('derive'));
$('#pull-platform')?.addEventListener('change', updatePullAuthHint);
$('#pull-target')?.addEventListener('input', updatePullAuthHint);
$('#pull-preview-btn')?.addEventListener('click', () => runPull({ save: false }));
$('#pull-save-btn')?.addEventListener('click', () => runPull({ save: true }));
$('#pull-chat-btn')?.addEventListener('click', () => runPull({ save: true, createChat: true }));
for (const p of ['caveduck', 'eden', 'dzmm']) {
  $(`#auth-save-${p}`)?.addEventListener('click', () => savePlatformCredential(p));
  $(`#auth-clear-${p}`)?.addEventListener('click', () => savePlatformCredential(p, { clear: true }));
}
$('#cloud-refresh-btn')?.addEventListener('click', () => refreshCloudSessions(1));
$('#cloud-platform')?.addEventListener('change', () => {
  $('#cloud-session-list').replaceChildren();
  pullHubState.cloudPage = 1;
});
$('#cloud-prev-btn')?.addEventListener('click', () => refreshCloudSessions(Math.max(1, pullHubState.cloudPage - 1)));
$('#cloud-next-btn')?.addEventListener('click', () => refreshCloudSessions(pullHubState.cloudPage + 1));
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
$('#derive-chat-btn')?.addEventListener('click', () => runDerive({ save: true, createChat: true }));
$('#wiz-blank-btn')?.addEventListener('click', () => runWizard({ useLlm: false }));
$('#wiz-ai-btn')?.addEventListener('click', () => runWizard({ useLlm: true }));
$('#wiz-chat-btn')?.addEventListener('click', () => runWizard({ useLlm: true, createChat: true }));
$('#open-personas')?.addEventListener('click', openPersonaDialog);
$('#persona-close')?.addEventListener('click', () => $('#persona-dialog').close());
$('#persona-reset')?.addEventListener('click', resetPersonaForm);
$('#persona-save')?.addEventListener('click', savePersona);
$('#open-worlds')?.addEventListener('click', () => openWorldDialog());
$('#world-close')?.addEventListener('click', () => $('#world-dialog').close());
$('#world-cancel')?.addEventListener('click', () => $('#world-dialog').close());
$('#world-select')?.addEventListener('change', (e) => selectWorldInModal(e.target.value));
$('#world-new')?.addEventListener('click', () => {
  worldModal.activeId = null;
  $('#world-select').value = '';
  $('#world-name').value = '';
  $('#world-desc').value = '';
  worldModal.entries = [];
  $('#world-del').disabled = true;
  renderWorldEntries();
  $('#world-name').focus();
});
$('#world-add-entry')?.addEventListener('click', () => {
  worldModal.entries.push({ name: '', keys: [], content: '', constant: false, enabled: true });
  renderWorldEntries();
});
$('#world-save')?.addEventListener('click', saveWorldModal);
$('#world-del')?.addEventListener('click', deleteWorldModal);
$('#open-prefs')?.addEventListener('click', openPrefsDialog);
$('#prefs-close')?.addEventListener('click', () => $('#prefs-dialog').close());
$('#prefs-cancel')?.addEventListener('click', () => $('#prefs-dialog').close());
$('#prefs-save')?.addEventListener('click', savePrefs);
$('#prefs-clone-btn')?.addEventListener('click', cloneCurrentChat);
$('#prefs-export-txt-btn')?.addEventListener('click', () => {
  if (!state.chatId) return;
  window.location.href = `/api/chats/${encodeURIComponent(state.chatId)}/export?format=txt`;
  say('已开始下载纯文本记录 (.txt)');
});
$('#prefs-toggle-reasoning')?.addEventListener('click', toggleReasoningVisibility);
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
$('#embedding-models-btn')?.addEventListener('click', fetchEmbeddingModels);
$('#decision-models-btn')?.addEventListener('click', fetchDecisionModels);
$('#embedding-test-btn')?.addEventListener('click', testEmbedding);
$('#decision-test-btn')?.addEventListener('click', testDecision);
$('#vector-reindex-btn')?.addEventListener('click', reindexVector);
$('#vector-prune-btn')?.addEventListener('click', pruneVectorModels);
$('#backup-export-btn')?.addEventListener('click', () => {
  const inc = $('#backup-include-secrets')?.checked ? '1' : '0';
  window.location.href = `/api/backup?secrets=${inc}`;
  say('已开始下载完整备份 (.zip)');
});
$('#backup-restore-btn')?.addEventListener('click', () => $('#backup-file')?.click());
$('#backup-file')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (f) await restoreBackupFile(f);
});
$('#cd-search-btn')?.addEventListener('click', () => searchCaveduck());
$('#cd-popular-btn')?.addEventListener('click', () => searchCaveduck({ popular: true }));
$('#cd-search-q')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); searchCaveduck(); }
});
$('#export-chat')?.addEventListener('click', () => {
  if (!state.chatId) return;
  window.location.href = `/api/chats/${encodeURIComponent(state.chatId)}/export`;
  say('已开始下载 JSONL（SillyTavern 也能读）');
});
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

applySendModeUI();
applyChatLayoutUI();

$('#send-mode-toggle')?.addEventListener('click', () => {
  sendMode = sendMode === 'enter' ? 'ctrl-enter' : 'enter';
  try { localStorage.setItem(SEND_MODE_KEY, sendMode); } catch { /* ignore */ }
  applySendModeUI();
  say(sendMode === 'enter' ? '已切换：Enter 发送，Shift+Enter 换行' : '已切换：Enter 换行，Ctrl/⌘+Enter 发送');
});

$('#chat-layout-toggle')?.addEventListener('click', () => {
  chatLayout = chatLayout === 'bubble' ? 'book' : 'bubble';
  try { localStorage.setItem(CHAT_LAYOUT_KEY, chatLayout); } catch { /* ignore */ }
  applyChatLayoutUI();
});

$('#scroll-bottom-btn')?.addEventListener('click', () => {
  scrollToBottom(true);
});

// 点击空白处自动收起已打开的消息「更多」菜单
document.addEventListener('click', (e) => {
  $$('.msg-more[open]').forEach((d) => {
    if (!d.contains(e.target)) d.removeAttribute('open');
  });
});

inputEl.addEventListener('compositionstart', () => { imeComposing = true; });
inputEl.addEventListener('compositionend', () => {
  // 延迟一帧复位，兼容 Safari 上屏回车紧跟 keydown 的时序
  setTimeout(() => { imeComposing = false; }, 0);
});

inputEl.addEventListener('input', () => {
  saveDraft(state.chatId, inputEl.value);
  autoResizeTextarea(inputEl);
  syncSendState();
});

const RP_WRAP_PAIRS = { '*': ['*', '*'], '「': ['「', '」'], '(': ['(', ')'], '（': ['（', '）'], '"': ['"', '"'] };
inputEl.addEventListener('keydown', (e) => {
  const isIme = imeComposing || e.isComposing || e.keyCode === 229;
  if (isIme) return;

  // 选中文字时按 * / 「 / ( / " 自动包裹，方便 RP 动作与对白输入
  if (RP_WRAP_PAIRS[e.key] && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const start = inputEl.selectionStart;
    const end = inputEl.selectionEnd;
    if (start !== end) {
      e.preventDefault();
      const [openCh, closeCh] = RP_WRAP_PAIRS[e.key];
      const selected = inputEl.value.slice(start, end);
      inputEl.setRangeText(`${openCh}${selected}${closeCh}`, start, end, 'select');
      inputEl.setSelectionRange(start + openCh.length, end + openCh.length);
      saveDraft(state.chatId, inputEl.value);
      autoResizeTextarea(inputEl);
      syncSendState();
      return;
    }
  }

  if (e.key === 'Enter') {
    const shouldSend = sendMode === 'enter'
      ? (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
      : (e.ctrlKey || e.metaKey);
    if (shouldSend) {
      e.preventDefault();
      send();
    }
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
  const files = [...(e.dataTransfer?.files ?? [])];
  if (!files.length) return;
  const inChat = !$('#view-chat')?.hidden && !!state.chatId;
  const isCardFile = (f) => /\.(charx|json|jsonl|ndjson)$/i.test(f.name || '');
  if (inChat && files.every((f) => !isCardFile(f))) {
    uploadComposerFiles(files);
  } else {
    importFiles(files);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (document.body.classList.contains('rail-open')) closeRail();
  }
});

// M15 事件绑定：群聊 / 全局筛选 / 多模态上传 / 生图 / 扩展中心
$('#open-group-create')?.addEventListener('click', () => openGroupDialog({ edit: false }));
$('#chats-new-group')?.addEventListener('click', () => openGroupDialog({ edit: false }));
$('#chat-group-edit')?.addEventListener('click', () => openGroupDialog({ edit: true }));
$('#group-close')?.addEventListener('click', () => $('#group-dialog')?.close());
$('#group-cancel')?.addEventListener('click', () => $('#group-dialog')?.close());
$('#group-save-btn')?.addEventListener('click', saveGroupDialog);
$('#group-add-char-btn')?.addEventListener('click', async () => {
  const cid = $('#group-add-char-sel')?.value;
  if (!cid || !state.chatId) return;
  state.chat = await api(`/api/chats/${encodeURIComponent(state.chatId)}/members`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ characterId: cid }),
  });
  renderGroupBar(state.chat);
  await openGroupDialog({ edit: true });
});
$('#group-mode-sel')?.addEventListener('change', async (e) => {
  if (!state.chatId) return;
  state.chat = await api(`/api/chats/${encodeURIComponent(state.chatId)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupMode: e.target.value }),
  });
  say(`群聊模式已切换：${e.target.value}`);
});
$('#group-turn-next')?.addEventListener('click', () => triggerGroupTurn(null));
$('#chats-filter-q')?.addEventListener('input', refreshGlobalChats);
$('#chats-filter-char')?.addEventListener('change', refreshGlobalChats);
$('#chats-filter-kind')?.addEventListener('change', refreshGlobalChats);
$('#chats-filter-pinned')?.addEventListener('change', refreshGlobalChats);

$('#attach-image-btn')?.addEventListener('click', () => $('#attach-image-input')?.click());
$('#attach-image-input')?.addEventListener('change', async (e) => {
  const files = e.target.files;
  if (files?.length) await uploadComposerFiles(files);
  e.target.value = '';
});
inputEl.addEventListener('paste', async (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    e.preventDefault();
    await uploadComposerFiles(files);
  }
});
$('#imagine-btn')?.addEventListener('click', () => {
  const val = inputEl.value.trim();
  const prompt = val || String(state.chat?.messages?.at(-1)?.body ?? '').slice(0, 100);
  if (val) { inputEl.value = ''; syncSendState(); }
  imagineForPrompt(prompt);
});

$('#open-extensions')?.addEventListener('click', () => openExtensionsDialog('presets'));
$('#ext-close')?.addEventListener('click', () => $('#ext-dialog')?.close());
$('#ext-close2')?.addEventListener('click', () => $('#ext-dialog')?.close());
$('#ext-tab-presets')?.addEventListener('click', () => switchExtTab('presets'));
$('#ext-tab-qr')?.addEventListener('click', () => switchExtTab('qr'));
$('#ext-tab-mcp')?.addEventListener('click', () => switchExtTab('mcp'));
$('#ext-tab-plugins')?.addEventListener('click', () => switchExtTab('plugins'));
$('#preset-import-btn')?.addEventListener('click', () => $('#preset-import-file')?.click());
$('#preset-import-file')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  try {
    await api('/api/prompt-presets/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: f.name.replace(/\.json$/i, ''), data: await f.text() }),
    });
    await refreshPresetsTab();
    say('ST 预设已导入');
  } catch (err) { say(`预设导入失败：${err.message}`, true); }
});
$('#pp-create-btn')?.addEventListener('click', async () => {
  const name = $('#pp-name')?.value.trim();
  if (!name) { say('填预设名称', true); return; }
  await api('/api/prompt-presets', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      systemBase: $('#pp-sys')?.value ?? '',
      writingRules: $('#pp-rules')?.value ?? '',
      postHistory: $('#pp-post')?.value ?? '',
    }),
  });
  $('#pp-name').value = '';
  await refreshPresetsTab();
  say('已新建对话预设');
});
$('#qr-add-btn')?.addEventListener('click', async () => {
  const label = $('#qr-label')?.value.trim();
  const content = $('#qr-content')?.value.trim();
  if (!label || !content) { say('标签和内容都要填', true); return; }
  await api('/api/quick-replies', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label,
      command: $('#qr-command')?.value.trim() ?? '',
      content,
      autoSend: !!$('#qr-autosend')?.checked,
    }),
  });
  $('#qr-label').value = '';
  $('#qr-command').value = '';
  $('#qr-content').value = '';
  await refreshQuickRepliesTab();
  await refreshQuickRepliesBar();
  say('已添加快捷回复');
});
$('#qr-seed-btn')?.addEventListener('click', async () => {
  for (const item of [
    { label: '继续推进', command: 'next', content: '（继续描写下一步动作与反应。）', autoSend: true },
    { label: '查看状态', command: 'status', content: '（请保持当前时间与内心心理细节。）', autoSend: false },
    { label: '换个场景', command: 'scene', content: '时间来到当晚稍后，你们移动到了另一个安静角落。', autoSend: false },
  ]) {
    await api('/api/quick-replies', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(item) });
  }
  await refreshQuickRepliesTab();
  await refreshQuickRepliesBar();
  say('已添加 3 条常用快捷回复');
});
$('#ext-tools-save')?.addEventListener('click', async () => {
  const patch = {
    toolsEnabled: !!$('#ext-tools-enabled')?.checked,
    toolsAllowWeb: !!$('#ext-tools-web')?.checked,
    mcpServerEnabled: !!$('#ext-mcp-server')?.checked,
  };
  const tk = $('#ext-tavily-key')?.value.trim();
  if (tk) patch.tavilyApiKey = tk;
  await api('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  say('工具与 MCP 开关已保存');
  await refreshMcpTab();
});
$('#mcp-add-btn')?.addEventListener('click', async () => {
  const name = $('#mcp-name')?.value.trim();
  const transport = $('#mcp-transport')?.value ?? 'http';
  const endpoint = $('#mcp-endpoint')?.value.trim();
  if (!name || !endpoint) { say('填写 MCP 名称与地址/命令', true); return; }
  const payload = transport === 'http'
    ? { name, transport, url: endpoint }
    : { name, transport, command: endpoint.split(/\s+/)[0], args: endpoint.split(/\s+/).slice(1) };
  await api('/api/mcp/servers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  $('#mcp-name').value = '';
  $('#mcp-endpoint').value = '';
  await refreshMcpTab();
  say('已添加 MCP 服务');
});
$('#plugin-import-btn')?.addEventListener('click', () => $('#plugin-import-file')?.click());
$('#plugin-import-file')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  try {
    await api(`/api/plugins/import?filename=${encodeURIComponent(f.name)}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(f.name) }, body: f,
    });
    await refreshPluginsTab();
    say('插件已导入');
  } catch (err) { say(`插件导入失败：${err.message}`, true); }
});
$('#plg-create-btn')?.addEventListener('click', async () => {
  const name = $('#plg-name')?.value.trim();
  const code = $('#plg-code')?.value.trim();
  if (!name || !code) { say('名称和代码不能为空', true); return; }
  await api('/api/plugins', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, code }) });
  $('#plg-name').value = '';
  await refreshPluginsTab();
  say('插件已安装');
});
$('#vars-refresh-btn')?.addEventListener('click', refreshPluginsTab);

// ---------------------------------------------------------------- 路由
async function route() {
  const hash = location.hash;
  const card = /^#\/c\/(.+)$/.exec(hash);
  const chat = /^#\/chat\/(.+)$/.exec(hash);
  const edit = /^#\/edit\/(.+)$/.exec(hash);
  const chatsPage = /^#\/chats$/.test(hash);
  const pullMatch = /^#\/pull(?:\?(.*))?$/.exec(hash);

  // 先只切外壳（同步，给 View Transition 一个干净的快照），再加载数据
  withViewTransition(() => {
    if (edit) showView('editor', '编辑');
    else if (chat) showView('chat', '对话');
    else if (card) showView('card', '角色');
    else if (chatsPage) showView('chats', '全部会话');
    else if (pullMatch) showView('pull', '三平台拉卡中心');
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
  } else if (chatsPage) {
    await ensureList();
    await showGlobalChats();
  } else if (pullMatch) {
    await ensureList();
    const qs = new URLSearchParams(pullMatch[1] ?? '');
    await openPullHub({
      tab: qs.get('tab') || 'pull',
      target: qs.get('target') || '',
      platform: qs.get('platform') || '',
    });
  } else {
    await showHome();
  }
  clearHeroNames();
  state.hasRouted = true;
}

// ---------------------------------------------------------------- 设置分区
// 五页签只切显隐，不改表单结构：保存时所有字段仍然一起提交。
function activateSettingsTab(name) {
  $$('#settings-tabs button').forEach((btn) => {
    const on = btn.dataset.settingsTab === name;
    btn.setAttribute('aria-selected', String(on));
    btn.classList.toggle('active', on);
  });
  $$('#settings-form fieldset[data-settings-tab]').forEach((fs) => {
    fs.hidden = fs.dataset.settingsTab !== name;
  });
}
$$('#settings-tabs button').forEach((btn) => {
  btn.addEventListener('click', () => activateSettingsTab(btn.dataset.settingsTab));
});
activateSettingsTab('connection');

window.addEventListener('hashchange', () => { route().catch((err) => say(err.message, true)); });
route().catch((err) => say(err.message, true));

// 编辑器按钮
$('#editor-back').addEventListener('click', async () => {
  if (editor.dirty && !await askConfirm('有改动还没保存，确定离开编辑器吗？', { title: '离开编辑器', okText: '离开', danger: true })) return;
  location.hash = editor.id ? `#/c/${encodeURIComponent(editor.id)}` : '#/';
});
$('#editor-save').addEventListener('click', saveEditor);

// ---------------------------------------------------------------- 主题
// V7 定稿四套主题。写到 <html data-theme> 上，CSS token 与原生控件一起换；
// 老版本存下的 auto/light/dark 自动映射，不让升级后变成默认色。
const THEME_KEY = 'caveduck-theme';
const THEMES = ['dynamic', 'paper', 'charcoal', 'warm'];
const THEME_LABEL = { dynamic: '微光烟熏', paper: '暖纸阅读', charcoal: '极简炭黑', warm: '深夜书房' };

function normalizeTheme(value) {
  if (THEMES.includes(value)) return value;
  if (value === 'light') return 'paper';
  return 'dynamic'; // dark / auto / 空值
}

function applyTheme(theme, { persist = true } = {}) {
  const t = normalizeTheme(theme);
  const root = document.documentElement;
  root.dataset.theme = t;
  root.style.colorScheme = t === 'paper' ? 'light' : 'dark';
  const btn = $('#theme-toggle');
  if (btn) {
    btn.textContent = THEME_LABEL[t];
    btn.setAttribute('aria-label', `主题：${THEME_LABEL[t]}（点击切换）`);
  }
  if (persist) { try { localStorage.setItem(THEME_KEY, t); } catch { /* 隐私模式 */ } }
}

$('#theme-toggle').addEventListener('click', () => {
  const cur = normalizeTheme(document.documentElement.dataset.theme);
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  withViewTransition(() => applyTheme(next));
});

// ?theme=paper 之类的参数只影响这一次渲染，不写 localStorage —— 截图与回归脚本用
const themeParam = new URLSearchParams(location.search).get('theme');
if (themeParam) {
  applyTheme(themeParam, { persist: false });
} else {
  try { applyTheme(localStorage.getItem(THEME_KEY) || 'dynamic'); } catch { applyTheme('dynamic'); }
}
