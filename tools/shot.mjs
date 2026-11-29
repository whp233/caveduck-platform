#!/usr/bin/env node
// tools/shot.mjs —— 零依赖无头 Edge 截图 + 控制台回归工具
//
// 不装任何 npm 包：用 Node 24 内置的全局 WebSocket 直接讲 CDP，
// 用系统已安装的 Edge（Chromium）跑 --headless=new。
//
// 示例命令（在项目根目录执行）：
//   1) 亮色首屏：
//      node tools/shot.mjs --url http://127.0.0.1:8787/ --out docs/shots/tool-check-light.png --viewport 1280x900
//   2) 暗色首屏（页面与 web/style.css 都支持 prefers-color-scheme）：
//      node tools/shot.mjs --url http://127.0.0.1:8787/ --out docs/shots/tool-check-dark.png --viewport 1280x900 --dark
//   3) 手机整页 + 2x + 先点开侧栏：
//      node tools/shot.mjs --url http://127.0.0.1:8787/ --out docs/shots/mobile-full.png --viewport 390x844 --full --scale 2 --click "#rail-toggle" --wait 800
//
// 输出约定（给脚本消费）：
//   stdout —— 只有一行 JSON 摘要（成功、有控制台错误、甚至部分失败都会打，便于 CI 解析）
//   stderr —— 人看的日志与错误原因
//   退出码 —— 0 正常；1 页面有 console 错误 / 未捕获异常 / load 超时（--allow-errors 可降级）；
//             2 工具自身失败（参数、找不到 Edge、CDP 不通、截图为空等）
//
// 生命周期：每次调用都起一个独立 user-data-dir 的 Edge，结束时 Browser.close，
// 不听话就 taskkill /T /F 连子进程一起收掉，最后删临时目录；不会碰你日常用的浏览器实例。
//
// 已知限制（都写在 README 注释里，别指望它比 Chromium 本身更强）：
//   * 只做「打开 → （可选点击）→ 等 → 截图 → 报错收集」，没有网络拦截、没有断言 DSL；
//   * --full 通过「把视口临时拉高到内容高度」实现，遇到 100vh/sticky 布局会有重排差异，
//     页面高度超过 20000px 会被截断并给出 warning；
//   * 空白检测是启发式：解码 PNG 后采样 64x64 个点，颜色只有 1 种才算空白；
//   * 图片尺寸 > 20KB 之类的门禁不在这里判定，交给调用方（tests / CI）。

import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';

// ════════════════════════════════════════════════════════════════════
// 常量
// ════════════════════════════════════════════════════════════════════

const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
].filter(Boolean);

const CONNECT_TIMEOUT_MS = 15_000;   // 等 /json/version 上线的最长时间
const CDP_REQUEST_TIMEOUT_MS = 20_000;

// ════════════════════════════════════════════════════════════════════
// CLI 解析
// ════════════════════════════════════════════════════════════════════

const USAGE = `用法: node tools/shot.mjs --url <URL> --out <PNG 路径> [选项]

必填:
  --url <URL>            要截图的页面地址
  --out <PATH>           输出 PNG 路径（目录不存在会自动创建）

截图选项:
  --viewport <WxH>       视口尺寸，默认 1280x900
  --scale <1|2>          deviceScaleFactor，默认 1（2 出 2x 高清图）
  --dark                 强制 prefers-color-scheme: dark（默认 light）
  --full                 整页截图（临时拉高视口，注意 100vh 布局会重排）
  --wait <ms>            页面 load 之后再等多久，默认 600
  --click <selector>     先点击再截图；可重复，按出现顺序执行
  --scroll-to <selector> 截图前把该元素滚到视口中间；可重复
  --timeout <ms>         等 Page.loadEventFired 的上限，默认 30000

行为控制:
  --allow-errors         页面有 console 错误/异常时仍返回退出码 0
  --fail-on-log          Log.entryAdded 里的 error（404 资源、被拒的 fetch）也算失败
  --keep-profile         不删临时 user-data-dir（排查浏览器侧问题时用）
  -h, --help             打印本帮助

断言（在真实 file:// / http 链路里跑，in-app 预览代理不吐本地脚本，别用它替代）:
  --eval <PATH>          截图完成后把该 JS 文件作为表达式在页面里执行（IIFE，可 await），
                         返回值进 stdout JSON 的 evals 数组；可重复，按顺序执行
  --eval-fail            任一 --eval 返回 false/null/undefined 或执行抛错时，退出码记 1

退出码: 0 正常 / 1 页面报错、load 超时或 --eval-fail 断言未过 / 2 工具自身失败`;

function parseArgs(argv) {
  const cfg = {
    url: '',
    out: '',
    viewport: { width: 1280, height: 900 },
    scale: 1,
    dark: false,
    full: false,
    wait: 600,
    preWait: 0,
    clicks: [],
    scrolls: [],
    timeout: 30_000,
    allowErrors: false,
    failOnLog: false,
    keepProfile: false,
    evals: [],
    evalFail: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${flag} 缺少值`);
      return v;
    };
    switch (flag) {
      case '--url': cfg.url = next(); break;
      case '--out': cfg.out = next(); break;
      case '--viewport': {
        const m = /^(\d+)x(\d+)$/i.exec(next());
        if (!m) throw new Error('--viewport 格式应为 WxH，例如 1280x900');
        cfg.viewport = { width: Number(m[1]), height: Number(m[2]) };
        break;
      }
      case '--scale': {
        const v = Number(next());
        if (v !== 1 && v !== 2) throw new Error('--scale 只能是 1 或 2');
        cfg.scale = v;
        break;
      }
      case '--dark': cfg.dark = true; break;
      case '--full': cfg.full = true; break;
      case '--wait': cfg.wait = Number(next()); break;
      case '--click': cfg.clicks.push(next()); break;
      case '--scroll-to': cfg.scrolls.push(next()); break;
      case '--pre-wait': cfg.preWait = Number(next()); break; // 点击前先等一会：给异步路由/请求留时间
      case '--timeout': cfg.timeout = Number(next()); break;
      case '--allow-errors': cfg.allowErrors = true; break;
      case '--fail-on-log': cfg.failOnLog = true; break;
      case '--keep-profile': cfg.keepProfile = true; break;
      case '--eval': cfg.evals.push(next()); break;
      case '--eval-fail': cfg.evalFail = true; break;
      case '-h':
      case '--help': cfg.help = true; break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }

  if (cfg.help) return cfg;
  if (!cfg.url) throw new Error('缺少 --url');
  if (!cfg.out) throw new Error('缺少 --out');
  if (!Number.isFinite(cfg.wait) || cfg.wait < 0) throw new Error('--wait 必须是非负毫秒数');
  if (!Number.isFinite(cfg.timeout) || cfg.timeout <= 0) throw new Error('--timeout 必须是正毫秒数');
  return cfg;
}

// ════════════════════════════════════════════════════════════════════
// 小工具
// ════════════════════════════════════════════════════════════════════

const log = (msg) => process.stderr.write(`[shot] ${msg}\n`);
// 排查「为什么跑得慢」用：SHOT_DEBUG=1 node tools/shot.mjs ...
const debugLog = (msg) => { if (process.env.SHOT_DEBUG) process.stderr.write(`[shot:debug] ${msg}\n`); };

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 按候选列表找 Edge；EDGE_PATH 环境变量优先级最高
function findEdge() {
  return EDGE_CANDIDATES.find((candidate) => existsSync(candidate)) || '';
}

// 拿一个系统分配的临时空闲端口：listen(0) → 读 port → 立刻关掉。
// 存在极小的 TOCTOU 窗口（端口被别人抢），但比写死端口靠谱得多。
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// 轮询 /json/version 直到 DevTools 端点可用（最多 15s）
async function waitForVersion(port, proc) {
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  const endpoint = `http://127.0.0.1:${port}/json/version`;
  let lastError = '未知错误';
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`Edge 启动即退出（code=${proc.exitCode}）`);
    try {
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const info = await res.json();
        if (info.webSocketDebuggerUrl) return info;
        lastError = '/json/version 里没有 webSocketDebuggerUrl';
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err?.message || String(err);
    }
    await sleep(120);
  }
  throw new Error(`等待 DevTools 端点超时：${endpoint}（最后错误：${lastError}）`);
}

// ════════════════════════════════════════════════════════════════════
// 极简 CDP 客户端（Node 24 全局 WebSocket，无依赖）
// ════════════════════════════════════════════════════════════════════

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.socket = null;
    this.nextId = 0;
    this.pending = new Map();   // id → { resolve, reject }
    this.handlers = new Map();  // method → Set<fn>
    this.closed = false;
    this.closeReason = '';
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(this.wsUrl);
      this.socket = socket;
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10_000);

      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      socket.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket 连接失败：${event?.message || 'unknown'}`));
      });
      // 浏览器被关掉时 pending 的请求要一起 reject，否则脚本会挂住
      socket.addEventListener('close', () => {
        this.closed = true;
        for (const [, { reject: rj }] of this.pending) rj(new Error(`CDP 连接已关闭${this.closeReason ? `：${this.closeReason}` : ''}`));
        this.pending.clear();
      });
      socket.addEventListener('message', (event) => this.#onMessage(event.data));
    });
  }

  #onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      return; // 非法帧直接忽略，CDP 不该出现，但不值得炸掉整个截图流程
    }

    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`${msg.error.message || 'CDP 错误'}（code=${msg.error.code}）`));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method) {
      const set = this.handlers.get(msg.method);
      if (!set) return;
      for (const fn of set) {
        try { fn(msg.params, msg.sessionId); }
        catch (err) { process.stderr.write(`[shot] 事件处理器异常 ${msg.method}: ${err?.message}\n`); }
      }
    }
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(fn);
    return () => this.handlers.get(method)?.delete(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    if (this.closed) return Promise.reject(new Error(`CDP 连接已关闭，无法发送 ${method}`));
    const id = ++this.nextId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 请求超时：${method}`));
      }, CDP_REQUEST_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });

      try {
        this.socket.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    try { this.socket?.close(); } catch { /* 已经关了就无所谓 */ }
  }
}

// ════════════════════════════════════════════════════════════════════
// 控制台 / 异常收集
// ════════════════════════════════════════════════════════════════════

// RemoteObject → 可读字符串（console.log 的实参、异常描述都用它）
function describeRemoteObject(obj) {
  if (!obj) return 'undefined';
  if ('value' in obj) {
    const v = obj.value;
    if (typeof v === 'string') return v.length > 2000 ? `${v.slice(0, 2000)}…` : v;
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  if (obj.unserializableValue) return obj.unserializableValue;
  return obj.description || obj.type || 'unknown';
}

function formatConsoleLocation(stackTrace) {
  const frame = stackTrace?.callFrames?.[0];
  if (!frame) return '';
  const loc = frame.url ? `${frame.url}:${(frame.lineNumber ?? 0) + 1}` : '';
  return loc ? ` (${loc})` : '';
}

function installDiagnostics(cdp, sessionId, buckets) {
  cdp.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid !== sessionId) return;
    const text = (params.args || []).map(describeRemoteObject).join(' ');
    const item = {
      type: params.type,
      text,
      location: formatConsoleLocation(params.stackTrace),
      timestamp: params.timestamp,
    };
    if (params.type === 'error' || params.type === 'warning' || params.type === 'assert') {
      buckets.console.push(item);
    }
    // log/info/debug 不收集：回归看的是错误，普通日志只会把 stdout 的 JSON 撑大
  });

  cdp.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid !== sessionId) return;
    const details = params.exceptionDetails || {};
    const description = details.exception?.description || details.text || '未捕获异常';
    buckets.pageErrors.push({
      text: description.length > 2000 ? `${description.slice(0, 2000)}…` : description,
      location: details.url ? `${details.url}:${(details.lineNumber ?? 0) + 1}` : '',
    });
  });

  // 网络层错误（404 的 js/css、被拒的 fetch）不算 console 错误，单独记账；
  // 默认不影响退出码；CI 要连 404 资源一起卡，加 --fail-on-log。
  cdp.on('Log.entryAdded', (params, sid) => {
    if (sid !== sessionId) return;
    const entry = params.entry || {};
    if (entry.level === 'error') {
      buckets.logErrors.push({
        source: entry.source,
        text: entry.text,
        location: entry.url ? `${entry.url}${entry.lineNumber ? `:${entry.lineNumber + 1}` : ''}` : '',
      });
    }
  });
}

// ════════════════════════════════════════════════════════════════════
// PNG 解码 + 空白检测
//   只处理 Chrome 截图会产出的形态：8bit、非隔行、RGB/RGBA。
//   目的不是做图片处理库，而是别让「截图成功但其实白屏」混过回归。
// ════════════════════════════════════════════════════════════════════

function pngStats(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) {
    return { width: 0, height: 0, distinctColors: null, blank: null, reason: '不是 PNG' };
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!width || !height || !bpp || bitDepth !== 8 || interlace !== 0 || idat.length === 0) {
    return { width, height, distinctColors: null, blank: null, reason: '不支持的 PNG 形态，跳过空白检测' };
  }

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  let prev = Buffer.alloc(stride);
  let cur = Buffer.alloc(stride);
  const colors = new Set();
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));

  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    for (let i = 0; i < stride; i++) {
      const x = raw[base + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: return { width, height, distinctColors: null, blank: null, reason: `未知过滤类型 ${filter}` };
      }
      cur[i] = v & 0xff;
    }

    if (y % stepY === 0) {
      for (let x = 0; x < width; x += stepX) {
        const i = x * bpp;
        colors.add((cur[i] << 16) | (cur[i + 1] << 8) | cur[i + 2]);
      }
    }

    const swap = prev;
    prev = cur;
    cur = swap;
  }

  return {
    width,
    height,
    distinctColors: colors.size,
    // 启发式：整张图只有一种颜色 → 基本可以断定白屏/纯色
    blank: colors.size <= 1,
    reason: '',
  };
}

// ════════════════════════════════════════════════════════════════════
// 页面操作
// ════════════════════════════════════════════════════════════════════

async function clickSelector(cdp, sessionId, selector) {
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`;

  const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }, sessionId);
  const box = result?.value;
  if (!box) throw new Error(`--click 选择器未命中任何元素：${selector}`);
  if (!box.w || !box.h) throw new Error(`--click 元素尺寸为 0（可能是 display:none）：${selector}`);

  const base = { x: box.x, y: box.y, button: 'left', buttons: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none', buttons: 0 }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, clickCount: 1 }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, clickCount: 1, buttons: 0 }, sessionId);
  await sleep(180); // 给点击后的过渡/请求一点时间，真正的稳定等待交给 --wait
}

async function scrollToSelector(cdp, sessionId, selector) {
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), height: Math.round(r.height) };
  })()`;
  const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }, sessionId);
  if (!result?.value) throw new Error(`--scroll-to 选择器未命中任何元素：${selector}`);
  await sleep(120);
}

// 等字体就绪 + 两帧 rAF，避免截到「字体换了一半」的中间态
async function settleLayout(cdp, sessionId) {
  const expression = `(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { readyState: document.readyState, href: location.href };
  })()`;
  const { result } = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  return result?.value || {};
}

// 整页截图：把视口临时拉到内容高度（最多迭代 3 次，防布局连锁变化）
async function captureFullPage(cdp, sessionId, viewport, scale, warnings) {
  let metrics = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
  let size = metrics.cssContentSize || metrics.contentSize;
  let height = Math.ceil(size.height);

  const MAX_HEIGHT = 20_000;
  if (height > MAX_HEIGHT) {
    warnings.push(`页面高度 ${height}px 超过 ${MAX_HEIGHT}px，已截断`);
    height = MAX_HEIGHT;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height,
      deviceScaleFactor: scale,
      mobile: false,
      screenWidth: viewport.width,
      screenHeight: height,
    }, sessionId);
    await sleep(120);
    metrics = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
    size = metrics.cssContentSize || metrics.contentSize;
    const next = Math.min(Math.ceil(size.height), MAX_HEIGHT);
    if (next <= height) break;
    height = next;
  }

  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
  }, sessionId);

  // 复原视口，保持摘要里的 viewport 与实际截图语义一致（截图已拿到，复原只影响后续步骤）
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: scale,
    mobile: false,
    screenWidth: viewport.width,
    screenHeight: viewport.height,
  }, sessionId);

  return { data: shot.data, height };
}

// ════════════════════════════════════════════════════════════════════
// Edge 生命周期
// ════════════════════════════════════════════════════════════════════

let activeChild = null;   // 供 Ctrl-C 时兜底清理

function launchEdge(edgePath, port, userDataDir, viewport) {
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--metrics-recording-only',
    '--mute-audio',
    `--window-size=${viewport.width},${viewport.height}`,
    '--remote-allow-origins=*',
    'about:blank',
  ];

  log(`启动 Edge（端口 ${port}）：${edgePath}`);
  const child = spawn(edgePath, args, { stdio: 'ignore', windowsHide: true });
  activeChild = child;

  child.on('error', (err) => log(`Edge 进程错误：${err.message}`));
  return child;
}

async function stopEdge(cdp, child) {
  const t0 = Date.now();
  const elapsed = () => `${Date.now() - t0}ms`;
  const exited = async (ms) => {
    if (child.exitCode !== null) return true;
    try {
      await withTimeout(new Promise((resolve) => child.once('exit', resolve)), ms, '等待 Edge 退出');
      return true;
    } catch {
      return false;
    }
  };

  // 先礼貌：Browser.close 会让 Chromium 自己退出并清理 GPU/渲染进程。
  // 注意不能 await 它的回包 —— 浏览器生效时会直接断掉 WS，回包可能永远不来，
  // 白等一个 1.5s 超时才叫亏。所以只发不等，改成盯进程退出。
  if (cdp && !cdp.closed) {
    cdp.send('Browser.close').catch(() => { /* 连接先断属于正常现象 */ });
  }
  const graceful = await exited(1000);
  debugLog(`Browser.close → 优雅退出=${graceful}（${elapsed()}）`);

  if (!graceful) {
    log('Browser.close 未在 1s 内生效，改用 taskkill /T /F 收进程树');
    const tkStart = Date.now();
    if (process.platform === 'win32' && child.pid) {
      await new Promise((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('exit', resolve);
        killer.on('error', resolve);
      });
    } else {
      try { child.kill('SIGKILL'); } catch { /* 已经没了 */ }
    }
    debugLog(`taskkill 返回（${Date.now() - tkStart}ms）`);
    await exited(2000);
    debugLog(`kill 后进程退出（${Date.now() - tkStart}ms）`);
  }

  cdp?.close();
  activeChild = null;
}

async function removeProfile(dir) {
  const t0 = Date.now();
  // Windows 上 Edge 退出后文件句柄可能还要几百毫秒才释放，带重试删
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      debugLog(`临时目录已删除（${Date.now() - t0}ms，第 ${attempt + 1} 次）`);
      return true;
    } catch (err) {
      if (attempt === 5) {
        log(`临时目录删除失败（可手动清理）：${dir} —— ${err?.message}`);
        return false;
      }
      await sleep(250);
    }
  }
  return false;
}

// ════════════════════════════════════════════════════════════════════
// 主流程
// ════════════════════════════════════════════════════════════════════

async function shoot(cfg) {
  const startedAt = Date.now();
  const mark = (label) => debugLog(`${label} @ ${Date.now() - startedAt}ms`);
  const edgePath = findEdge();
  if (!edgePath) {
    throw new Error(`找不到 Edge，可用 EDGE_PATH 环境变量指定。候选：\n  ${EDGE_CANDIDATES.join('\n  ')}`);
  }

  const outPath = path.resolve(cfg.out);
  await fs.mkdir(path.dirname(outPath), { recursive: true });

  const port = await freePort();
  const userDataDir = path.join(os.tmpdir(), `caveduck-shot-${process.pid}-${Date.now()}`);
  await fs.mkdir(userDataDir, { recursive: true });

  const buckets = { console: [], pageErrors: [], logErrors: [] };
  const warnings = [];
  const evalResults = [];
  let child = null;
  let cdp = null;
  let sessionId = '';
  let summary = null;

  try {
    child = launchEdge(edgePath, port, userDataDir, cfg.viewport);
    const version = await waitForVersion(port, child);
    mark('edge-ok');
    log(`DevTools 就绪：${version.Browser || 'Edge'} @ ${port}`);

    cdp = new CdpConnection(version.webSocketDebuggerUrl);
    await cdp.connect();

    // 用 Target.createTarget + flatten attach：绕开 /json/new 在 GET/PUT 上的版本差异。
    // 注意：width/height/browserContextId 这些只在 newWindow:true 时合法，
    // 视口与缩放统一交给 Emulation.setDeviceMetricsOverride 管。
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    mark('target-attached');
    log(`页面 target 已连接：${targetId}`);

    const send = (method, params) => cdp.send(method, params, sessionId);

    await send('Page.enable', {});
    await send('Runtime.enable', {});
    await send('Log.enable', {});
    installDiagnostics(cdp, sessionId, buckets);

    // 视口与配色方案必须在导航前设好，避免首屏闪一下再变
    await send('Emulation.setDeviceMetricsOverride', {
      width: cfg.viewport.width,
      height: cfg.viewport.height,
      deviceScaleFactor: cfg.scale,
      mobile: false,
      screenWidth: cfg.viewport.width,
      screenHeight: cfg.viewport.height,
    });
    await send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [{ name: 'prefers-color-scheme', value: cfg.dark ? 'dark' : 'light' }],
    });

    // 先挂 load 监听再导航；about:blank 的 load 事件早于这里，不会被误判
    let loadResolve = null;
    const loadPromise = new Promise((resolve) => { loadResolve = resolve; });
    cdp.on('Page.loadEventFired', (_params, sid) => {
      if (sid !== sessionId || !loadResolve) return;
      const done = loadResolve;
      loadResolve = null;
      done(true);
    });

    mark('before-navigate');
    log(`导航：${cfg.url}`);
    const navigation = await send('Page.navigate', { url: cfg.url });
    if (navigation.errorText) throw new Error(`导航失败：${navigation.errorText}`);

    mark('nav-sent');
    const loaded = await Promise.race([
      loadPromise,
      sleep(cfg.timeout).then(() => false),
    ]);
    if (!loaded) {
      warnings.push(`等待 Page.loadEventFired 超时（${cfg.timeout}ms），仍继续截图`);
      log(warnings[warnings.length - 1]);
    }

    mark('load-settled');
    if (cfg.preWait > 0) await sleep(cfg.preWait);
    for (const selector of cfg.clicks) {
      log(`点击：${selector}`);
      await clickSelector(cdp, sessionId, selector);
    }

    mark('clicks-done');
    for (const selector of cfg.scrolls) {
      log(`滚动到：${selector}`);
      await scrollToSelector(cdp, sessionId, selector);
    }
    // 等字体就绪 + 两帧 rAF；给个上限，别让一个迟迟不加载的 webfont 把工具挂死
    let settled = {};
    try {
      settled = await withTimeout(settleLayout(cdp, sessionId), 5000, '等待字体/布局稳定');
    } catch (err) {
      warnings.push(err.message);
      log(warnings[warnings.length - 1]);
    }
    if (cfg.wait > 0) await sleep(cfg.wait);

    mark('layout-settled');
    let shot;
    let pageHeight = 0;
    if (cfg.full) {
      const full = await captureFullPage(cdp, sessionId, cfg.viewport, cfg.scale, warnings);
      shot = full.data;
      pageHeight = full.height;
    } else {
      const result = await send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: false,
      });
      shot = result.data;
    }

    const buffer = Buffer.from(shot, 'base64');
    if (buffer.length === 0) throw new Error('Page.captureScreenshot 返回空数据');
    await fs.writeFile(outPath, buffer);
    mark('screenshot-done');

    const stats = pngStats(buffer);
    if (stats.blank === true) warnings.push('截图只有一种颜色，疑似空白页');
    if (stats.blank === null) warnings.push(stats.reason || '空白检测被跳过');

    // ── --eval 断言：截图已落盘，这里随便折腾 DOM 都不影响视觉记录 ──
    if (cfg.evals.length > 0) {
      for (const file of cfg.evals) {
        const abs = path.resolve(file);
        let source;
        try {
          source = await fs.readFile(abs, 'utf8');
        } catch (err) {
          throw new Error(`--eval 文件读不到：${abs}（${err?.message || err}）`);
        }
        let value;
        try {
          const { result, exceptionDetails } = await send('Runtime.evaluate', {
            expression: source,
            awaitPromise: true,
            returnByValue: true,
          });
          if (exceptionDetails) {
            throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || '页面内执行抛错');
          }
          value = result?.value === undefined ? null : result?.value;
        } catch (err) {
          evalResults.push({ file: abs, ok: false, error: err?.message || String(err) });
          log(`断言 ${path.basename(file)}：执行失败 —— ${err?.message || err}`);
          continue;
        }
        const okValue = !(value === false || value === null);
        evalResults.push({ file: abs, ok: okValue, value });
        const preview = (() => {
          try {
            const text = JSON.stringify(value);
            return text === undefined ? 'undefined' : (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);
          } catch { return String(value); }
        })();
        log(`断言 ${path.basename(file)}：${okValue ? '通过' : '未通过'} → ${preview}`);
      }
    }

    const pageFailed = buckets.console.length > 0 || buckets.pageErrors.length > 0 || !loaded;
    const logFailed = cfg.failOnLog && buckets.logErrors.length > 0;
    const evalFailed = cfg.evalFail && evalResults.some((r) => !r.ok);
    const ok = cfg.allowErrors ? !logFailed && !evalFailed : !pageFailed && !logFailed && !evalFailed;

    summary = {
      ok,
      url: cfg.url,
      finalUrl: settled.href || cfg.url,
      out: outPath,
      bytes: buffer.length,
      width: stats.width,
      height: stats.height,
      contentHeight: cfg.full ? pageHeight : stats.height,
      viewport: `${cfg.viewport.width}x${cfg.viewport.height}`,
      scale: cfg.scale,
      dark: cfg.dark,
      full: cfg.full,
      clicks: cfg.clicks,
      scrolls: cfg.scrolls,
      preWait: cfg.preWait,
      wait: cfg.wait,
      readyState: settled.readyState || '',
      loadTimedOut: !loaded,
      blank: stats.blank,
      distinctColors: stats.distinctColors,
      consoleErrors: buckets.console,
      pageErrors: buckets.pageErrors,
      logErrors: buckets.logErrors,
      evals: evalResults,
      warnings,
      durationMs: Date.now() - startedAt,
    };

    log(`截图完成：${outPath}（${stats.width}x${stats.height}，${(buffer.length / 1024).toFixed(1)}KB）`);
    if (buckets.console.length || buckets.pageErrors.length) {
      log(`页面报错：console=${buckets.console.length} pageErrors=${buckets.pageErrors.length}（--allow-errors 可忽略）`);
    }
  } finally {
    await stopEdge(cdp, child);
    if (!cfg.keepProfile) await removeProfile(userDataDir);
    else log(`保留临时 profile：${userDataDir}`);
  }

  return summary;
}

// Ctrl-C 时页面上还挂着 Edge：兜底 taskkill，避免残留进程
process.on('SIGINT', () => {
  log('收到 SIGINT，清理 Edge 后退出');
  if (activeChild?.pid && process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(activeChild.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { activeChild?.kill(); } catch { /* 已经没了 */ }
  }
  process.exit(130);
});

// ── 入口 ───────────────────────────────────────────────────────────

let cfg;
try {
  cfg = parseArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`[shot] 参数错误：${err.message}\n\n${USAGE}\n`);
  process.exit(2);
}

if (cfg.help) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(0);
}

try {
  const summary = await shoot(cfg);
  // stdout 只留这一行 JSON，方便 `node tools/shot.mjs ... | jq .consoleErrors`
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  process.exit(summary.ok ? 0 : 1);
} catch (err) {
  process.stderr.write(`[shot] 失败：${err?.stack || err?.message || err}\n`);
  // 失败也给一行可消费的 JSON，省得调用方靠 stderr 猜
  process.stdout.write(`${JSON.stringify({ ok: false, url: cfg.url, out: cfg.out, error: err?.message || String(err) })}\n`);
  process.exit(2);
}
