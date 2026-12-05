// 白名单条件表达式求值器（移植自 tavern-home/src/core/conditionExpr.ts，零 eval / new Function）。
//
// 支持语法：||  &&  !  (  )  .  ===  !==  ==  !=  >=  <=  >  <
// 支持字面量与标识符（含中/日文与全角标识符），并阻止 __proto__ / constructor 原型链访问。
export const CONDITION_MAX_LENGTH = 4000;

const MULTI_OPS = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||'];
const SINGLE_OPS = '()!.<>';
const ID_START = /[A-Za-z_$\u3040-\u30ff\u3400-\u9fff\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/;
const ID_PART = /[A-Za-z0-9_$\u3040-\u30ff\u3400-\u9fff\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      let s = '';
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < src.length) { s += src[i + 1]; i += 2; continue; }
        s += src[i];
        i++;
      }
      if (i >= src.length) throw new Error('字符串未闭合');
      i++;
      out.push({ t: 'str', v: s });
      continue;
    }
    if (c >= '0' && c <= '9') {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      const raw = src.slice(i, j);
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`非法数字：${raw}`);
      out.push({ t: 'num', v: n });
      i = j;
      continue;
    }
    if (ID_START.test(c)) {
      let j = i;
      while (j < src.length && ID_PART.test(src[j])) j++;
      out.push({ t: 'id', v: src.slice(i, j) });
      i = j;
      continue;
    }
    const multi = MULTI_OPS.find((o) => src.startsWith(o, i));
    if (multi) {
      out.push({ t: 'op', v: multi });
      i += multi.length;
      continue;
    }
    if (SINGLE_OPS.includes(c)) {
      out.push({ t: 'op', v: c });
      i++;
      continue;
    }
    throw new Error(`不支持的字符：${c}`);
  }
  return out;
}

function toFiniteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function compare(op, l, r) {
  if (l === null || l === undefined || r === null || r === undefined) return false;
  const nl = toFiniteNumber(l);
  const nr = toFiniteNumber(r);
  if (nl !== null && nr !== null) {
    if (op === '>') return nl > nr;
    if (op === '<') return nl < nr;
    if (op === '>=') return nl >= nr;
    return nl <= nr;
  }
  const a = String(l);
  const b = String(r);
  if (op === '>') return a > b;
  if (op === '<') return a < b;
  if (op === '>=') return a >= b;
  return a <= b;
}

class Parser {
  constructor(toks, scope) {
    this.p = 0;
    this.toks = toks;
    this.scope = scope;
  }
  peek() { return this.toks[this.p]; }
  eatOp(...ops) {
    const t = this.peek();
    if (t && t.t === 'op' && ops.includes(t.v)) {
      this.p++;
      return t.v;
    }
    return null;
  }
  parse() {
    const v = this.parseOr();
    if (this.p !== this.toks.length) throw new Error('表达式尾部存在多余符号');
    return v;
  }
  parseOr() {
    let l = this.parseAnd();
    while (this.eatOp('||')) l = Boolean(l) || Boolean(this.parseAnd());
    return l;
  }
  parseAnd() {
    let l = this.parseNot();
    while (this.eatOp('&&')) l = Boolean(l) && Boolean(this.parseNot());
    return l;
  }
  parseNot() {
    if (this.eatOp('!')) return !this.parseNot();
    return this.parseCmp();
  }
  parseCmp() {
    const l = this.parseMember();
    const op = this.eatOp('===', '!==', '==', '!=', '>=', '<=', '>', '<');
    if (!op) return l;
    const r = this.parseMember();
    switch (op) {
      case '===': return l === r;
      case '!==': return l !== r;
      // eslint-disable-next-line eqeqeq
      case '==': return l == r;
      // eslint-disable-next-line eqeqeq
      case '!=': return l != r;
      default: return compare(op, l, r);
    }
  }
  parseMember() {
    let cur = this.parsePrimary();
    while (this.eatOp('.')) {
      const tok = this.peek();
      if (!tok || tok.t !== 'id') throw new Error('点号后缺少属性名');
      this.p++;
      if (FORBIDDEN_KEYS.has(tok.v) || cur == null || typeof cur !== 'object') {
        cur = undefined;
        continue;
      }
      cur = Object.prototype.hasOwnProperty.call(cur, tok.v) ? cur[tok.v] : undefined;
    }
    return cur;
  }
  parsePrimary() {
    if (this.eatOp('(')) {
      const inner = this.parseOr();
      if (!this.eatOp(')')) throw new Error('缺少右括号');
      return inner;
    }
    const t = this.peek();
    if (!t) throw new Error('表达式意外结束');
    this.p++;
    if (t.t === 'num' || t.t === 'str') return t.v;
    if (t.t === 'id') {
      if (t.v === 'true') return true;
      if (t.v === 'false') return false;
      if (t.v === 'null') return null;
      if (t.v === 'undefined') return undefined;
      if (FORBIDDEN_KEYS.has(t.v)) return undefined;
      return Object.prototype.hasOwnProperty.call(this.scope, t.v) ? this.scope[t.v] : undefined;
    }
    throw new Error(`意外符号：${t.v}`);
  }
}

/** 安全求值条件表达式；空串默认放行（fallback=true），非法表达式 fail-closed 返回 false。 */
export function evaluateCondition(expr, scope = {}, { fallback = false } = {}) {
  const src = String(expr ?? '').trim();
  if (!src) return fallback;
  if (src.length > CONDITION_MAX_LENGTH) return false;
  try {
    const toks = tokenize(src);
    if (!toks.length) return fallback;
    return Boolean(new Parser(toks, scope && typeof scope === 'object' ? scope : {}).parse());
  } catch {
    return false;
  }
}
