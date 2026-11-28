// 角色表情立绘差分纯逻辑：从 card.data.assets 提取可用情绪图 + 从回复识别/剥离情绪标签。
export const DEFAULT_EMOTIONS = ['neutral', 'happy', 'sad', 'angry', 'shy', 'surprised', 'thinking'];

const MOOD_KEYWORDS = {
  happy: ['开心', '高兴', '笑', '微笑', '愉悦', '欢喜', '得意', '轻笑', '嘴角上扬', 'smile', 'laugh', 'happy', 'grin'],
  sad: ['难过', '伤心', '落泪', '哭', '忧伤', '低落', '叹气', '黯然', '悲伤', 'sad', 'cry', 'tears', 'sigh'],
  angry: ['生气', '愤怒', '恼火', '冷脸', '瞪', '皱眉', '斥责', '怒', '咬牙', 'angry', 'frown', 'glare', 'mad'],
  shy: ['害羞', '脸红', '耳根', '羞涩', '别过脸', '支吾', '不好意思', '发烫', 'blush', 'shy', 'embarrassed'],
  surprised: ['惊讶', '吃惊', '一怔', '瞪大眼', '愣住', '意外', '居然', '怎么会', 'surprised', 'shocked', 'gasp'],
  thinking: ['思索', '思考', '沉吟', '若有所思', '犹豫', '打量', '分析', 'hmm', 'think', 'ponder'],
};

const EMOTION_ALIASES = {
  joy: 'happy', glad: 'happy', cheerful: 'happy', 开心: 'happy', 微笑: 'happy', 高兴: 'happy',
  sorrow: 'sad', upset: 'sad', 难过: 'sad', 伤心: 'sad', 哭泣: 'sad',
  mad: 'angry', furious: 'angry', annoyed: 'angry', 生气: 'angry', 愤怒: 'angry',
  blush: 'shy', embarrassed: 'shy', 害羞: 'shy', 脸红: 'shy',
  shock: 'surprised', amazed: 'surprised', 惊讶: 'surprised', 吃惊: 'surprised',
  ponder: 'thinking', 思考: 'thinking', 沉思: 'thinking',
  calm: 'neutral', normal: 'neutral', default: 'neutral', 平静: 'neutral', 常态: 'neutral',
};

export function normalizeEmotionName(name = '') {
  const key = String(name ?? '').trim().toLowerCase();
  if (!key) return '';
  return EMOTION_ALIASES[key] ?? key;
}

/** 从卡的 assets / Caveduck 媒体清单里整理 { emotion -> url } 映射表。 */
export function extractExpressionMap(card = null) {
  const out = {};

  // Caveduck 卡的媒体清单：本地化过的 poster/static 优先，未下载时退回远程 URL
  const mediaExprs = card?.data?.extensions?.caveduck?.media?.expressions;
  if (Array.isArray(mediaExprs)) {
    for (const e of mediaExprs) {
      const name = normalizeEmotionName(e?.key ?? e?.label ?? '');
      const uri = String(e?.poster?.localUrl || e?.static?.localUrl || e?.video?.localUrl
        || e?.poster?.url || e?.static?.url || e?.video?.url || '').trim();
      if (name && uri) out[name] = uri;
    }
  }

  const assets = card?.data?.assets;
  if (Array.isArray(assets)) {
    for (const a of assets) {
      if (!a || typeof a !== 'object') continue;
      const type = String(a.type ?? '').toLowerCase();
      if (!['emotion', 'expression', 'x_expression', 'sprite'].includes(type)) continue;
      const name = normalizeEmotionName(a.name ?? a.emotion ?? '');
      const uri = String(a.uri ?? a.url ?? '').trim();
      if (name && uri) out[name] = uri;
    }
  }
  const ext = card?.data?.extensions?.caveduck?.expressions;
  if (ext && typeof ext === 'object') {
    for (const [k, v] of Object.entries(ext)) {
      const name = normalizeEmotionName(k);
      if (name && typeof v === 'string' && v.trim()) out[name] = v.trim();
    }
  }
  return out;
}

/** 从模型回复里抽出 `[mood:happy]` / `<mood>happy</mood>` 标签，或用关键词启发式命中。 */
export function extractMood(rawText = '', expressionMap = {}) {
  const text = String(rawText ?? '');
  const available = Object.keys(expressionMap || {});
  const tagRe = /\[(?:mood|emotion)\s*:\s*([^\]\s]+)\s*\]|<(?:mood|emotion)>([^<\s]+)<\/(?:mood|emotion)>/gi;

  let explicitMood = '';
  const body = text.replace(tagRe, (_, a, b) => {
    explicitMood = normalizeEmotionName(a || b);
    return '';
  }).trim();

  if (explicitMood) {
    return { mood: explicitMood, body, url: expressionMap[explicitMood] ?? null, source: 'tag' };
  }

  if (!available.length) return { mood: '', body: text, url: null, source: 'none' };

  const lower = text.toLowerCase();
  for (const emo of available) {
    if (emo === 'neutral') continue;
    const words = MOOD_KEYWORDS[emo] ?? [emo];
    if (words.some((w) => lower.includes(w.toLowerCase()))) {
      return { mood: emo, body: text, url: expressionMap[emo], source: 'heuristic' };
    }
  }
  if (expressionMap.neutral) {
    return { mood: 'neutral', body: text, url: expressionMap.neutral, source: 'default' };
  }
  return { mood: '', body: text, url: null, source: 'none' };
}

/** 只要角色挂了表情立绘，就在状态协议旁顺手教模型附带 [mood:...] 标记。 */
export function buildExpressionDirective(expressionMap = {}) {
  const keys = Object.keys(expressionMap || {});
  if (!keys.length) return '';
  return `【立绘表情提示】当前角色配有表情立绘（${keys.join(' / ')}）。如需切换立绘表情，请在回复最末尾单独附带标签 [mood:表情名]（只写一个最贴合的英文/键名，不要多余解释）。`;
}

// ---------------------------------------------------------------------------
// 多图情境回复（Multi-Image Reply / 角色图库）
// ---------------------------------------------------------------------------

export const SCENE_ASSET_TYPES = new Set(['scene', 'media', 'gallery', 'cg', 'illustration', 'background']);

export function normalizeSceneTag(tag = '') {
  return String(tag ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s/\\:]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 从卡中整理可随情境展示的多张配图清单 [{ tag, caption, url, videoUrl?, posterUrl? }]。 */
export function extractSceneMediaList(card = null, { includeExpressionsFallback = false } = {}) {
  const seenUrls = new Set();
  const seenTags = new Set();
  const out = [];

  const pushItem = (rawTag, rawCaption, rawUrl, extra = {}) => {
    const tag = normalizeSceneTag(rawTag || rawCaption);
    const url = String(rawUrl ?? '').trim();
    if (!tag || !url) return;
    if (seenTags.has(tag) || seenUrls.has(url)) return;
    seenTags.add(tag);
    seenUrls.add(url);
    out.push({
      tag,
      caption: String(rawCaption ?? rawTag ?? tag).trim() || tag,
      url,
      ...(extra.videoUrl ? { videoUrl: extra.videoUrl } : {}),
      ...(extra.posterUrl ? { posterUrl: extra.posterUrl } : {}),
    });
  };

  for (const a of Array.isArray(card?.data?.assets) ? card.data.assets : []) {
    if (!a || typeof a !== 'object') continue;
    const type = String(a.type ?? '').trim().toLowerCase();
    if (!SCENE_ASSET_TYPES.has(type)) continue;
    pushItem(a.name ?? a.tag, a.desc ?? a.caption ?? a.name ?? a.tag, a.uri ?? a.url);
  }

  const extMedia = card?.data?.extensions?.caveduck?.sceneMedia;
  if (Array.isArray(extMedia)) {
    for (const item of extMedia) {
      if (!item || typeof item !== 'object') continue;
      pushItem(item.tag ?? item.name, item.caption ?? item.desc ?? item.tag ?? item.name, item.url ?? item.uri, {
        videoUrl: item.videoUrl,
        posterUrl: item.posterUrl,
      });
    }
  }

  if (includeExpressionsFallback) {
    // 优先吸收 Caveduck 富媒体清单：带着 imageNameInternal 语义描述与 poster/static/video 多形态
    const mediaExprs = card?.data?.extensions?.caveduck?.media?.expressions;
    if (Array.isArray(mediaExprs)) {
      for (const e of mediaExprs) {
        const tag = e?.key ?? e?.label ?? '';
        const posterUrl = String(e?.poster?.localUrl || e?.static?.localUrl || e?.poster?.url || e?.static?.url || '').trim();
        const videoUrl = String(e?.video?.localUrl || e?.video?.url || '').trim();
        const url = posterUrl || videoUrl;
        const caption = String(e?.internal || e?.label || tag).trim();
        pushItem(tag, caption, url, { videoUrl, posterUrl });
      }
    }
    const exprMap = extractExpressionMap(card);
    for (const [emo, url] of Object.entries(exprMap)) {
      pushItem(emo, `${emo} 情绪`, url);
    }
  }

  return out;
}

/** 开启「包含多张图像的回复」且存在可用图库时，向提示词注入可用图片标签列表。 */
export function buildSceneImagesDirective(gallery = [], { enabled = false, maxPerTurn = 3 } = {}) {
  if (!enabled || !Array.isArray(gallery) || !gallery.length) return '';
  const items = gallery.slice(0, 24).map((g) => (g.caption && g.caption !== g.tag ? `${g.tag}（${g.caption}）` : g.tag));
  return [
    `【多图情境回复已开启】当前角色共有 ${gallery.length} 张可展示的情境图/CG：${items.join(' / ')}。`,
    `请根据叙事进展，在回复中最契合的段落后穿插 1～${Math.max(1, Number(maxPerTurn) || 3)} 张图片标签，格式为单独一行 [img:标签名]（或 [scene:标签名]）；只允许使用上方列出的标签，不要编造不存在的图片名或外部链接。`,
  ].join('\n');
}

function matchGalleryItem(rawKey, gallery = []) {
  const key = normalizeSceneTag(rawKey);
  if (!key) return null;
  const exact = gallery.find((g) => g.tag === key);
  if (exact) return exact;
  const lowered = String(rawKey ?? '').trim().toLowerCase();
  return gallery.find((g) => g.caption.toLowerCase() === lowered || g.tag.includes(key) || key.includes(g.tag)) ?? null;
}

/**
 * 从回复中解析内联 `[img:tag]` / `[scene:tag]` 标记并清理正文，记录对应的段落挂载位置；
 * 开启 allowHeuristic 且未显式输出标签时，按语境关键词补充最贴合的 1～2 张图片。
 */
export function extractSceneImages(rawText = '', gallery = [], { maxImages = 4, allowHeuristic = false } = {}) {
  const src = String(rawText ?? '');
  const list = Array.isArray(gallery) ? gallery : [];
  const cap = Math.max(1, Math.min(8, Number(maxImages) || 4));
  const tagRe = /\[(?:img|image|scene|cg)\s*:\s*([^\]\r\n]+?)\s*\]|<(?:img|scene)>([^<\r\n]+?)<\/(?:img|scene)>/gi;

  // 把文本按标签切成段落/标记流，先算出每张合法标签前的非空段落序号，再拼回干净正文
  const images = [];
  const seenUrls = new Set();
  const pieces = [];
  let lastIndex = 0;
  let match;
  while ((match = tagRe.exec(src)) !== null) {
    pieces.push(src.slice(lastIndex, match.index));
    lastIndex = match.index + match[0].length;
    const prefixClean = pieces.join('').replace(/\n{3,}/g, '\n\n').trim();
    const paraIdx = prefixClean ? Math.max(0, prefixClean.split(/\n\s*\n/).filter((p) => p.trim()).length - 1) : -1;
    const hit = matchGalleryItem(match[1] ?? match[2] ?? '', list);
    if (hit && !seenUrls.has(hit.url) && images.length < cap) {
      seenUrls.add(hit.url);
      images.push({
        tag: hit.tag,
        caption: hit.caption,
        url: hit.url,
        ...(hit.videoUrl ? { videoUrl: hit.videoUrl } : {}),
        ...(hit.posterUrl ? { posterUrl: hit.posterUrl } : {}),
        afterParagraph: paraIdx,
        source: 'tag',
      });
    }
  }
  pieces.push(src.slice(lastIndex));

  const body = pieces
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!images.length && allowHeuristic && list.length) {
    const bodyLower = body.toLowerCase();
    const scored = [];
    for (const g of list) {
      const tokens = new Set([
        ...g.tag.split(/[_-]+/).filter((t) => t.length >= 2),
        ...g.caption.toLowerCase().split(/[\s,，。、/|_-]+/).filter((t) => t.length >= 2),
        ...(MOOD_KEYWORDS[g.tag] ?? []),
      ]);
      let score = 0;
      for (const tok of tokens) {
        if (bodyLower.includes(tok.toLowerCase())) score += 1;
      }
      if (score > 0) scored.push({ item: g, score });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const { item } of scored.slice(0, Math.min(2, cap))) {
      seenUrls.add(item.url);
      images.push({
        tag: item.tag,
        caption: item.caption,
        url: item.url,
        ...(item.videoUrl ? { videoUrl: item.videoUrl } : {}),
        ...(item.posterUrl ? { posterUrl: item.posterUrl } : {}),
        afterParagraph: null,
        source: 'heuristic',
      });
    }
  }

  return { body, images };
}
