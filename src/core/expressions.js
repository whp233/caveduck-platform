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

/** 从卡的 assets 里整理 { emotion -> url } 映射表。 */
export function extractExpressionMap(card = null) {
  const out = {};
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
