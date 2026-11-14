# UI 整备：从「能用的界面」到「有系统的界面」

> 2026-11-15。触发：Chromium Dev 两条推文（[1](https://x.com/ChromiumDev/status/2121339675667309047) / [2](https://x.com/ChromiumDev/status/2121014221563396156)）讲的是
> **Modern Web Guidance 1.0**：把「现代 Web 平台能力 + Baseline 兼容数据 + 可访问性规则」做成
> 给编码 agent 用的 skills 与 legacy-scan。仓库 `GoogleChrome/modern-web-guidance`（13.8k star）。
> 我把它 clone 下来读了 UI 相关的指南（css / visual-design / ui-behaviors / ui-components），
> 然后按 `frontend-design` skill 的 polish 流程重做了这套界面。

---

## 1. 那两条推文到底在说什么

- **Modern Web Guidance 1.0 正式发布**，是 Chrome / Edge / Firefox / MDN 联合维护的「agent 知识包」；
  里面是人工审过的 Web 标准做法、Baseline 浏览器目标、a11y 规则，装进 coding agent 后可以：
  `npx modern-web-guidance@latest install`（安装 skills）、`legacy-scan .`（扫旧写法）。
- 仓库里不是泛泛的文档，而是 **208 篇可执行指南**，每篇都有 MANDATORY / DO / DON'T 与代码片段。
  这次直接用到的是：
  | 指南 | 用在哪 |
  |---|---|
  | `visual-design/dark-mode` | `color-scheme` + `light-dark()` 一套 token 服务两主题，`<meta name="color-scheme">` 免白闪 |
  | `visual-design/contrast-color`、`improve-text-layout-and-legibility` | 对比度与 `text-wrap: balance/pretty` |
  | `ui-behaviors/animate-to-from-top-layer` | `<dialog>` 用 `@starting-style` + `transition-behavior: allow-discrete` 进出 |
  | `ui-components/dialog` | 原生 modal 语义，`overscroll-behavior: contain` 防背景滚动，`closedby="any"` 点遮罩关 |
  | `ui-behaviors/same-document-transitions` | 卡 → 对话的共享元素过渡（`view-transition-name: hero`） |
  | `css/animate-to-intrinsic-sizes` | `interpolate-size: allow-keywords`，展开区高度可过渡 |
  | `forms/ime-safe-enter-submit` | 中文输入法下 Enter 不误发（`e.isComposing`） |
  | `visual-design/customize-scrollbar-color-and-thickness` | `scrollbar-color` / `scrollbar-width`，thumb 对比 ≥3:1 |
  | `ui-components/card`、`spacing`/`tokens` 相关 | 卡片层次、间距档位 |

## 2. 做了什么（按 polish 流程，一次改一类）

1. **建立 token 单源**：`web/tokens.json`（颜色 OKLCH + light/dark 两值、7 档间距、4 档圆角、3 档阴影、动效时长与缓动）。
   CSS 里同名变量引用；只有一个主强调色（黄铜 `--accent`），成功/警告/危险只作语义。
2. **主题系统**：`color-scheme: light dark` + `light-dark()`；顶栏加了「自动 / 亮 / 暗」三态开关，写 localStorage；
   原生控件（滚动条、输入框）跟着走。
3. **排版**：标题 `text-wrap: balance`、正文 `pretty`、数字 `tabular-nums`；定义 `--measure: 72ch` 控行长；
   字级与字重收敛到 4 档 / 3 档。
4. **层次**：去掉「处处描边」，只给需要分组的区域容器；靠字号、留白、表面色差建立层次；
   卡片阴影只在 hover 出现。
5. **动效**（全部服从 `prefers-reduced-motion`）：
   - 视图切换包 `document.startViewTransition`，卡片缩略图与对话头像共享 `view-transition-name: hero`；
   - 消息气泡 `@starting-style` 入场；抽屉用 `visibility + translate` 进出；
   - 弹窗 `@starting-style` + `allow-discrete` + `overlay`；toast 同样；
   - 顶栏阴影用滚动驱动动画（`animation-timeline: scroll()`），滚了才出现。
6. **表单**：输入框 `field-sizing: content`（老浏览器 JS 兜底），中文输入法 Enter 不误发；
   输入为空时「发送」禁用（`:disabled` + 44px 触控目标）。
7. **a11y**：加 skip-link（Tab 第一下可直达内容）、`:focus-visible` 焦点环、`aria-live` 的日志区与 toast、
   按钮 `type="button"` 与 aria-label、`dialog` 用原生语义不重复 `role="dialog"`。
8. **状态栏面板**：从「占满一屏的浅色大块」改成默认收起的一行摘要
   （`状态栏 · 20:05 · 她好像知道我在找什么`），展开才看完整模板；展开状态记在 localStorage。

## 3. 证据（同视口 before / after）

| | before | after |
|---|---|---|
| 卡库 | `docs/shots/ui-before-list.png` | `docs/shots/ui-after-list-dark.png` / `ui-after-list-mobile.png` |
| 对话 | `docs/shots/ui-before-chat.png` | `docs/shots/ui-after-chat-dark.png` / `ui-after-chat-light.png` |

实测数据（Edge 157 headless，脚本取计算样式再用 canvas 换成 sRGB 算 WCAG 比值）：

```
对比度（暗）  正文 15.52:1 · faint 5.64:1 · tag 8.01:1
对比度（亮）  正文 14.60:1 · faint 7.97:1 · tag 6.10:1      （小字门槛 4.5:1）
横向溢出      360px: 0 · 768px: 0 · 1280px: 0
发送按钮      初始 disabled=true，输入后 false
Esc 关弹窗    true        skip-link 首个 Tab 焦点：命中
console 报错  0
```

期间修掉的三个真 bug（都是这次重写暴露的）：

1. `.chat` 的 `display:flex` 盖掉了 `[hidden]`，导致列表页底部叠着对话页头 —— 加全局 `[hidden] { display:none !important }`
   （drawer 单独提权，它要靠 visibility 退场）。
2. `.btn` 同理，`发送` 与 `停止` 同时可见。
3. `.widget` 上写 `color-scheme: light` 会**按元素**解析 `light-dark()`，把面板底色也变浅 ——
   改成只让模板内部浅色（`.widget > * { color-scheme: light }`）。

## 4. 还没做

- 空卡库时的引导页只是文案，没做插画/示例卡。
- 卡库只有一张卡时右侧大片留白 —— 之后可以加「最近会话」区块。
- 亮色主题下作者模板（羊皮纸）与页面底色的过渡还能再柔一点。
- 未做 axe 全量审计；上面只覆盖对比度、焦点、溢出、语义标签这几项。
