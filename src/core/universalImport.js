// 通用 URL 角色卡解析器（Chub / CharacterHub / JanitorAI / Pygmalion / HTML Meta / 裸卡链接）。
//
// 安全与合规约束：
//   - 仅读取公开 URL（http / https）；遇到验证码 / Cloudflare 人机拦截 / 登录墙如实报告阻断原因，绝不绕过。
//   - 返回统一结构，交由 card.js normalizeCard 或 library.importBytes 处理。
import { htmlToText } from './derive.js';
import { blankCard, normalizeCard } from './card.js';
import { importBuffer } from './cardio.js';

const ANTI_BOT_RE = /cf-browser-verification|challenge-platform|turnstile|hcaptcha|recaptcha|verify you are human|just a moment\.\.\./i;

/** 识别非 Caveduck/Eden/DZMM 的任意 HTTP(S) 卡链，归类成 chub / janitorai / generic。 */
export function classifyUniversalUrl(rawUrl = '') {
  let u;
  try {
    u = new URL(String(rawUrl).trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();

  if (/(^|\.)(chub\.ai|characterhub\.org|gateway\.chub\.ai|api\.chub\.ai)$/i.test(host)) {
    const clean = u.pathname.replace(/^\/+/, '').replace(/^characters\//i, '').replace(/^api\/characters\//i, '');
    return { kind: 'chub', url: u.toString(), fullPath: clean };
  }
  if (/(^|\.)(janitorai\.com)$/i.test(host)) {
    return { kind: 'janitorai', url: u.toString(), pathname: u.pathname };
  }
  return { kind: 'generic', url: u.toString(), pathname: u.pathname };
}

/** 构造可拉取的 Chub API 地址。 */
export function chubApiUrl(fullPath = '') {
  const clean = String(fullPath).replace(/^\/+|\/+$/g, '');
  return `https://api.chub.ai/api/characters/${clean.split('/').map(encodeURIComponent).join('/')}?full=true`;
}

/** 把 Chub API 响应或 definition 转成本平台 V3 卡。 */
export function chubPayloadToCard(payload = {}, sourceUrl = '') {
  const node = payload?.node ?? payload?.data ?? payload;
  const def = node?.definition ?? node;
  if (!def || typeof def !== 'object') throw new Error('Chub 返回数据里缺少角色定义');

  // 若 Chub 已经直接给了 V2/V3 embedded 卡对象，先试直接 normalize
  if (def.spec && def.data) {
    return {
      card: normalizeCard(def).card,
      avatarUrl: node.max_res_url || node.avatar_url || payload.max_res_url || '',
    };
  }

  const card = blankCard(String(def.name ?? node.name ?? '未命名').trim() || '未命名');
  card.data.description = String(def.description ?? node.description ?? '').trim();
  card.data.personality = String(def.personality ?? def.tavern_personality ?? '').trim();
  card.data.scenario = String(def.scenario ?? '').trim();
  card.data.first_mes = String(def.first_message ?? def.first_mes ?? '').trim();
  card.data.mes_example = String(def.example_dialogs ?? def.mes_example ?? '').trim();
  card.data.system_prompt = String(def.system_prompt ?? '').trim();
  card.data.post_history_instructions = String(def.post_history_instructions ?? '').trim();
  card.data.creator_notes = String(node.tagline ?? def.creator_notes ?? '').trim();
  card.data.creator = String(node.creator ?? def.creator ?? '').trim();
  card.data.tags = Array.isArray(node.topics) ? node.topics.map(String)
    : (Array.isArray(def.tags) ? def.tags.map(String) : []);
  if (Array.isArray(def.alternate_greetings)) {
    card.data.alternate_greetings = def.alternate_greetings.map(String).filter(Boolean);
  }
  const book = def.embedded_lorebook ?? node.embedded_lorebook ?? def.character_book;
  if (book && typeof book === 'object') card.data.character_book = book;
  if (sourceUrl) card.data.source = [sourceUrl];

  return {
    card: normalizeCard(card).card,
    avatarUrl: String(node.max_res_url || node.avatar_url || payload.max_res_url || '').trim(),
  };
}

function decodeHtmlAttr(s = '') {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractMetaTag(html, key) {
  const re = new RegExp(`<meta\\s+[^>]*(?:property|name)=["']${key}["'][^>]*content=["']([^"']*)["'][^>]*>|<meta\\s+[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["'][^>]*>`, 'i');
  const m = re.exec(html);
  return decodeHtmlAttr((m?.[1] ?? m?.[2] ?? '').trim());
}

/** 从普通 HTML 卡页抽取内嵌 JSON（__NEXT_DATA__ / JSON-LD / OpenGraph）。 */
export function extractCardFromHtml(html = '', sourceUrl = '') {
  const src = String(html ?? '');
  if (ANTI_BOT_RE.test(src)) {
    throw Object.assign(
      new Error('目标页面触发了人机验证（Cloudflare/CAPTCHA），本地拉取无法自动通过，请先在浏览器导出 PNG/JSON 后拖入本地酒馆。'),
      { status: 403, code: 'captcha_required' },
    );
  }

  // 1) Next.js __NEXT_DATA__（JanitorAI / Character Tavern 类站点常见）
  const nextMatch = /<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(src);
  if (nextMatch?.[1]) {
    try {
      const nextJson = JSON.parse(nextMatch[1]);
      const cand = findCharacterObject(nextJson);
      if (cand) return cand;
    } catch { /* 继续下一策略 */ }
  }

  // 2) application/ld+json
  const ldRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldm;
  while ((ldm = ldRe.exec(src))) {
    try {
      const obj = JSON.parse(ldm[1]);
      const cand = findCharacterObject(obj);
      if (cand) return cand;
    } catch { /* continue */ }
  }

  // 3) OpenGraph fallback
  const title = extractMetaTag(src, 'og:title') || extractMetaTag(src, 'twitter:title')
    || (/<title[^>]*>([^<]+)<\/title>/i.exec(src)?.[1] ?? '').trim();
  const desc = extractMetaTag(src, 'og:description') || extractMetaTag(src, 'description');
  const image = extractMetaTag(src, 'og:image') || extractMetaTag(src, 'twitter:image');

  if (!title && !desc) {
    throw Object.assign(new Error('网页里没有解析到角色卡 JSON 或 OpenGraph 信息（可能是仅客户端渲染或需要登录）。'), { status: 422 });
  }

  const card = blankCard(htmlToText(title).slice(0, 60) || '网页导入角色');
  card.data.description = htmlToText(desc);
  if (sourceUrl) card.data.source = [sourceUrl];
  return { card: normalizeCard(card).card, avatarUrl: image || '' };
}

function findCharacterObject(root, depth = 0) {
  if (!root || typeof root !== 'object' || depth > 7) return null;
  if (!Array.isArray(root)) {
    const looksChar = (typeof root.name === 'string' && root.name.trim())
      && (typeof root.first_message === 'string' || typeof root.first_mes === 'string'
        || typeof root.personality === 'string' || typeof root.description === 'string'
        || typeof root.scenario === 'string');
    if (looksChar) {
      const card = blankCard(root.name.trim());
      card.data.description = String(root.description ?? root.definition ?? '').trim();
      card.data.personality = String(root.personality ?? '').trim();
      card.data.scenario = String(root.scenario ?? '').trim();
      card.data.first_mes = String(root.first_message ?? root.first_mes ?? '').trim();
      card.data.mes_example = String(root.example_dialogs ?? root.mes_example ?? '').trim();
      if (Array.isArray(root.tags)) card.data.tags = root.tags.map(String).filter(Boolean);
      const avatar = String(root.avatar_url || root.avatar || root.image || root.max_res_url || '').trim();
      return { card: normalizeCard(card).card, avatarUrl: avatar };
    }
    if (root.definition || (root.spec && root.data)) {
      return chubPayloadToCard(root);
    }
    for (const v of Object.values(root)) {
      const hit = findCharacterObject(v, depth + 1);
      if (hit) return hit;
    }
  } else {
    for (const item of root) {
      const hit = findCharacterObject(item, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** 依据响应头与字节自动把任意 HTTP 响应解析成 { card, avatar, avatarUrl, format }。 */
export function parseUniversalResponse({ buf, contentType = '', url = '' } = {}) {
  const ct = String(contentType).toLowerCase();
  if (ct.includes('image/png') || ct.includes('application/zip') || /\.charx(\?|$)/i.test(url)) {
    const res = importBuffer(buf, { filename: url.split('/').pop()?.split('?')[0] || 'card.png' });
    return { card: res.card, avatar: res.avatar, avatarUrl: '', format: `universal-${res.format}` };
  }
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
  if (ct.includes('application/json') || text.trimStart().startsWith('{')) {
    const obj = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (obj?.spec || obj?.data?.name || obj?.first_mes) {
      return { card: normalizeCard(obj).card, avatar: null, avatarUrl: obj?.avatar_url || obj?.data?.avatar || '', format: 'universal-json' };
    }
    if (obj?.node || obj?.definition || obj?.tavern_personality || obj?.first_message) {
      const res = chubPayloadToCard(obj, url);
      return { card: res.card, avatar: null, avatarUrl: res.avatarUrl, format: 'chub-api' };
    }
    const found = findCharacterObject(obj);
    if (found) return { card: found.card, avatar: null, avatarUrl: found.avatarUrl, format: 'universal-json' };
    return { card: normalizeCard(obj).card, avatar: null, avatarUrl: '', format: 'universal-json' };
  }
  const htmlParsed = extractCardFromHtml(text, url);
  return { card: htmlParsed.card, avatar: null, avatarUrl: htmlParsed.avatarUrl, format: 'universal-html' };
}
