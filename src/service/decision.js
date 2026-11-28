// 决策服务：把「这一轮要不要检索、检索什么、是不是场外指令」交给决策模型。
//
// 设计原则：
//   1. **绝不阻塞主流程**。决策模型挂了、超时、没配 —— 一律退回启发式，不抛给用户。
//   2. **只做判断题**。System One 擅长带概率的 typed answer，不擅长自由生成，
//      所以检索词由本地启发式抽，决策模型只负责 need_memory / ooc / intent 三票。
//   3. **可解释**。plan 里带 mode / confidence / latency，提示词检查器和设置页都能看到。
import { decide, deriveDecisionBase, DecisionError } from '../providers/decisions.js';

/** 这些字单独出现时是语法连接词，不适合当检索词，也用来切分长句。 */
const STOP = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '这个', '那个',
  '什么', '怎么', '为什么', '可以', '帮我', '一下', '现在', '然后', '就是', '但是',
  '因为', '所以', '如果', '还是', '已经', '没有', '一个', '一些', '继续', '开始',
  '好的', '嗯', '啊', '吧', '呢', '吗', '哦', '哈', '对', '不', '是', '在', '有',
  '说', '做', '去', '来', '看', '想', '要', '会', '能', '就', '都', '也', '很',
]);

/** 单字切分符：中文没有空格，靠这些高频虚词把长句拆成名词块。 */
const SPLIT_CHARS = new Set([...'的了是在把被就都也还又很太和与给对向从到吗呢吧啊呀哦嗯你他她它我']);
/** 块首/块尾的虚词：剥掉之后剩下的才是实词。 */
const TRIM_HEAD = /^[那这哪个些一有和与及把将被让使就都也还又很太]+/;
const TRIM_TAIL = /[的了着呢吗吧啊呀哦嗯在上下里中内外边]+$/;

const OOC_STRONG = /^\s*(?:[（(\[【]\s*)?(?:ooc|oob|场外|出戏|作者的话|系统提示|指令\s*[:：])/i;
const OOC_VERB = /(?:请|帮我|麻烦你?|给我)\s*(?:总结|概括|翻译|润色|改写|扩写|列个?|整理|解释一下)/;

/**
 * 从一句话里抽 1-3 个检索词。
 *
 * 为什么要抽而不是整句丢给 FTS：search.js 是逐字切分 + AND，
 * 一句 30 字的话会变成 30 个必须同时出现的字，几乎必然 0 命中。
 * 这里先按虚词把句子切成名词块，再按「短块优先」挑 1-3 个，分别检索后 RRF 融合。
 */
export function extractQueries(text, { max = 3 } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];

  const quoted = [...raw.matchAll(/[「『“"]([^」』”"]{2,16})[」』”"]/g)].map((m) => m[1].trim());
  const cleaned = raw
    .replace(/[*_`~#>]/g, ' ')
    .replace(/[「」『』“”"]/g, ' ')
    .replace(/[，。！？、；：,.!?;:\s/\\|()[\]{}<>【】…—–-]+/g, '|');

  const blocks = [];
  for (const run of cleaned.split('|')) {
    if (!run) continue;
    if (/^[A-Za-z0-9_]+$/.test(run)) {
      if (run.length >= 3) blocks.push(run);
      continue;
    }
    let cur = '';
    for (const ch of run) {
      if (SPLIT_CHARS.has(ch)) {
        if (cur) blocks.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur) blocks.push(cur);
  }

  const candidates = [];
  for (const q of quoted) candidates.push({ text: q, score: 10 });
  for (const block of blocks) {
    const stripped = block.replace(TRIM_HEAD, '').replace(TRIM_TAIL, '').trim();
    if (stripped.length < 2 || stripped.length > 8) continue;
    if (STOP.has(stripped)) continue;
    // 2-4 字的名词块最像实体，权重高一点
    candidates.push({ text: stripped, score: stripped.length <= 4 ? 3 : 2 });
  }

  const out = [];
  const seen = new Set();
  for (const c of candidates.sort((a, b) => b.score - a.score)) {
    if (seen.has(c.text)) continue;
    seen.add(c.text);
    out.push(c.text);
    if (out.length >= max) break;
  }
  if (!out.length) {
    const fallback = raw.replace(/\s+/g, ' ').trim().slice(0, 24);
    if (fallback) out.push(fallback);
  }
  return out;
}

/** 纯应声/推进词：这句本身没有可回忆的内容，不必检索。 */
const TRIVIAL = /^(?:嗯+|哦+|啊+|好+|行|是|对|继续|然后呢|接下来呢|开始吧|走吧|知道了)[。！？!?…\s]*$/;

/** 没有决策模型时的兜底判断。宁可多检索一次，也不要漏掉旧伏笔。 */
export function heuristicPlan(text) {
  const s = String(text ?? '').trim();
  const ooc = OOC_STRONG.test(s) || (s.length <= 40 && OOC_VERB.test(s));
  return {
    mode: 'heuristic',
    // 中文里 3 个字就可能是「黄铜钥匙」这种实体，不能按英文词数直觉设门槛
    needMemory: !ooc && !TRIVIAL.test(s) && [...s].length >= 3,
    ooc,
    intent: ooc ? 'meta' : (/[?？]$/.test(s) ? 'ask' : 'talk'),
    queries: extractQueries(s),
    confidence: null,
    latencyMs: 0,
  };
}

const PLAN_QUESTIONS = [
  {
    name: 'need_memory',
    type: 'predicate',
    instructions: '回答用户这句话，是否需要回忆之前剧情里出现过的人物、地点、物品、约定或旧伏笔？只看当前这句话就能答的，选否。',
    criteria: { true: '需要回忆旧信息', false: '只看当前这句就够' },
  },
  {
    name: 'ooc',
    type: 'predicate',
    instructions: '这句话是不是场外指令（要求写作、总结、翻译、改设定、讨论模型本身），而不是角色在故事里的行动或对白？',
    criteria: { true: '场外指令', false: '故事内的行动或对白' },
  },
  {
    name: 'intent',
    type: 'choice',
    instructions: '这句话的主要意图',
    choices: [
      { value: 'talk', description: '对白、闲聊、回应' },
      { value: 'act', description: '做出动作、移动、使用物品' },
      { value: 'ask', description: '提问、确认信息' },
      { value: 'meta', description: '场外要求或系统指令' },
    ],
  },
];

/** 决策模型的 JSON 兜底：没有 System One 的网关用聊天模型判三题。 */
function chatFallbackPrompt(text, state) {
  return [
    {
      role: 'system',
      content: [
        '你是角色扮演平台的回合规划器。只输出一个 JSON 对象，不要解释、不要代码块。',
        '字段：need_memory(0-1), ooc(0-1), intent(talk|act|ask|meta)。',
        'need_memory：回答这句话是否需要回忆之前的剧情细节。',
        'ooc：这句话是否是场外指令（写作/翻译/改设定/讨论模型），而不是故事内对白或行动。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `当前状态：${JSON.stringify(state ?? {})}\n用户这句话：${String(text ?? '').slice(0, 800)}`,
    },
  ];
}

function parseLooseJson(text) {
  const s = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const body = fenced ? fenced[1] : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

export class DecisionService {
  /** @param {import('./chat.js').ChatService} chatService */
  constructor(chatService, { fetchImpl = null } = {}) {
    this.chatService = chatService;
    this.fetchImpl = fetchImpl;
    this.lastError = null;
  }

  /** 测试/离线用：换掉底层 fetch，不碰全局。 */
  setFetchImpl(fn) {
    this.fetchImpl = fn ?? null;
    return this;
  }

  get db() {
    return this.chatService.db;
  }

  /** 决策模型配置。baseUrl 为空时从聊天 base 推导（OpenCode Go 的 systemone 段）。 */
  config(settings) {
    const s = settings ?? this.chatService.runtime(null);
    const mode = String(s.decisionMode ?? 'systemone').toLowerCase();
    const explicitBase = String(s.decisionBaseUrl ?? '').trim();
    const baseUrl = explicitBase || deriveDecisionBase(s.baseUrl);
    return {
      enabled: !!s.decision,
      mode: mode === 'chat' ? 'chat' : mode === 'off' ? 'off' : 'systemone',
      model: String(s.decisionModel ?? '').trim(),
      baseUrl,
      apiKey: String(s.decisionApiKey ?? '').trim() || String(s.apiKey ?? ''),
      headers: s.headers ?? {},
      timeoutMs: Math.max(1000, Number(s.decisionTimeoutMs) || 12_000),
    };
  }

  /**
   * 规划这一轮：要不要检索、检索什么、是不是场外。
   * 永不抛错：任何失败都退回 heuristicPlan。
   */
  async plan({ text, state = {}, settings = null, signal = null } = {}) {
    const cfg = this.config(settings);
    const started = Date.now();
    if (!cfg.enabled || cfg.mode === 'off' || !cfg.model) {
      const h = heuristicPlan(text);
      return { ...h, latencyMs: Date.now() - started };
    }

    try {
      if (cfg.mode === 'chat') {
        const out = await this._planViaChat({ text, state, cfg, signal });
        return { ...out, latencyMs: Date.now() - started };
      }
      const res = await decide({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        headers: cfg.headers,
        model: cfg.model,
        state: { 用户这句话: String(text ?? '').slice(0, 1200), 当前状态: state },
        questions: PLAN_QUESTIONS,
        timeoutMs: cfg.timeoutMs,
        fetchImpl: this.fetchImpl ?? globalThis.fetch,
        signal,
      });
      const need = res.answers.need_memory;
      const ooc = res.answers.ooc;
      const intent = res.answers.intent;
      const needMemory = (need?.probability ?? 0) >= 0.5;
      const isOoc = (ooc?.probability ?? 0) >= 0.6;
      return {
        mode: 'systemone',
        needMemory: isOoc ? false : needMemory,
        ooc: isOoc,
        intent: intent?.value ?? (isOoc ? 'meta' : 'talk'),
        queries: extractQueries(text),
        confidence: {
          needMemory: need?.probability ?? null,
          ooc: ooc?.probability ?? null,
          intent: intent?.confidence ?? null,
        },
        model: res.model,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      this.lastError = err instanceof DecisionError ? err.message : String(err?.message ?? err);
      const h = heuristicPlan(text);
      return { ...h, fallbackReason: this.lastError, latencyMs: Date.now() - started };
    }
  }

  async _planViaChat({ text, state, cfg, signal }) {
    const provider = this.chatService.providerFor({ provider: 'openai' });
    if (typeof provider.complete !== 'function') throw new Error('当前 provider 不支持 complete()');
    const out = await provider.complete({
      baseUrl: cfg.baseUrl || undefined,
      apiKey: cfg.apiKey,
      headers: cfg.headers,
      model: cfg.model,
      messages: chatFallbackPrompt(text, state),
      temperature: 0,
      maxTokens: 200,
      signal,
      timeoutMs: cfg.timeoutMs,
    });
    const json = parseLooseJson(out?.text ?? out);
    if (!json) throw new Error('决策模型没有返回可解析的 JSON');
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
    };
    const intent = ['talk', 'act', 'ask', 'meta'].includes(String(json.intent)) ? String(json.intent) : 'talk';
    return {
      mode: 'chat',
      needMemory: num(json.need_memory) >= 0.5 && intent !== 'meta',
      ooc: num(json.ooc) >= 0.6 || intent === 'meta',
      intent,
      queries: extractQueries(text),
      confidence: { needMemory: num(json.need_memory), ooc: num(json.ooc), intent: null },
      model: cfg.model,
    };
  }

  /** 设置页的「测一下」：发三题固定探针，把原始答案回给前端。 */
  async test(settings = null) {
    const cfg = this.config(settings);
    if (!cfg.model) throw new DecisionError('还没填决策模型名');
    const res = await decide({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      headers: cfg.headers,
      model: cfg.model,
      state: '用户说：「把口袋里的黄铜钥匙递给守门人」。当前地点：钟楼门口。',
      questions: PLAN_QUESTIONS,
      timeoutMs: cfg.timeoutMs,
      fetchImpl: this.fetchImpl ?? globalThis.fetch,
    });
    return {
      ok: true,
      mode: cfg.mode,
      model: res.model,
      baseUrl: cfg.baseUrl,
      answers: res.answers,
      usage: res.usage,
    };
  }
}
