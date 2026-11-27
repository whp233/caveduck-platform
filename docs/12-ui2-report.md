# 界面重做（UI2）：从「一页 + 抽屉」到「四视图 + 左栏索引」

> 版本 0.7.0。对应 commit：`f075948`（`web/index.html` / `web/style.css` / `web/app.js` 全部重写）、`8729d24`（截图工具与截图）。
> 截图目录 `docs/shots/ui2-*.png`。本文每条结论后面是 `文件:行号`，截图部分标了「已核对」的是这次逐张看过的。

---

## 1. 背景：旧界面哪里不对

上一版（`docs/08-ui-pass.md`）把 token、双主题、动效、a11y 做完了，但**信息架构还是「一个列表 + 一个详情抽屉」**——旧界面的存档截图在 `docs/shots/ui-before-list.png`、`ui-after-drawer.png`，`docs/08-ui-pass.md:42, 73` 也写着抽屉用 `visibility + translate` 进出。

| 旧问题 | 表现 |
|---|---|
| 抽屉塞了太多东西 | 角色简介、字数、标签、世界书、校验提示、会话列表、导出按钮全挤在右侧抽屉里，滚动很长 |
| 没有「角色页」 | 从列表点开是抽屉，关掉就回到列表；想换会话得重新点卡 |
| 会话不好回 | 钻不进 URL：只能进角色 → 翻抽屉 → 找会话，后退键也不按视图走 |
| 两套导航并存 | 全局入口（导入 / 模型 / 主题）在顶栏，角色相关操作在抽屉里，视线要在两个方向之间跳 |
| 长表单的通用问题 | 设置项越加越多之后，页脚按钮会跟着内容滚出视口（这一轮用 `grid-template-rows: auto 1fr auto` 把它钉住） |

这一轮不改后端，只改 `web/`（三个文件全量重做），目标是：**四个视图各管一件事，左栏只回答「我是谁/去哪」，浮层只负责一次性任务**。

---

## 2. 信息架构与路由

| 视图 | 哈希 | DOM | 进入函数 |
|---|---|---|---|
| 卡库（书架） | `#/` | `#view-home`（`web/index.html:61-85`） | `showHome()` `web/app.js:273-280` |
| 角色页 | `#/c/:id` | `#view-card`（`index.html:88-116`） | `openCard()` `app.js:305-322` |
| 对话 | `#/chat/:id` | `#view-chat`（`index.html:119-167`） | `showChat()` `app.js:469-490` |
| 卡编辑器 | `#/edit/:id` | `#view-editor`（`index.html:170-188`） | `openEditor()` `app.js:1014-1035` |
| 模型设置（弹层） | — | `<dialog id="settings-dialog">`（`index.html:193-278`） | `openSettings()` `app.js:1280-1320` |
| 记忆（弹层） | — | `<dialog id="memory-dialog">`（`index.html:281-312`） | `openMemory()` `app.js:896` |
| 提示词全文（弹层） | — | `<dialog id="prompt-dialog">`（`index.html:315-324`） | `openPromptInspector()` `app.js:859-885` |

路由解析就四行正则（`app.js:1518-1522`），`hashchange` 重跑（`app.js:1547`）。**抽屉没了**：详情是独立视图，浏览器后退键直接可用。

左栏（`#rail`，`index.html:16-44`）在桌面是固定 276px 列（`--rail-w`，`style.css:59`），内容只有：品牌、搜索、角色列表、导入按钮、底部「模型 / 主题」。它不随主视图切换而重建，靠 `renderRail()` 标当前项。

---

## 3. 设计系统

全部 token 在 `web/style.css:14-68` 的 `:root` 里。**注意：`web/tokens.json` 现在没有被任何文件引用**（`web/` 下 grep `tokens.json` 命中 0 次），实际单源是 `style.css` 的 `:root`。

| 类别 | 值 | 行号 |
|---|---|---|
| 表面 | `--bg` / `--surface` / `--surface-2` / `--surface-3`，亮色是纸（oklch 96.6%），暗色是墨（oklch 16.8%） | `style.css:18-21` |
| 文字 | `--ink` / `--ink-2` / `--ink-3` 三级 | `:23-25` |
| 强调 | 唯一彩色是黄铜 `--brass`（55% 0.115 66 → 79% 0.100 74），另有 `--brass-dim` / `--brass-wash` / `--on-brass` | `:27-31` |
| 状态 | `--danger` / `--danger-wash` / `--ok` | `:33-35` |
| 线 | `--line` 13% 墨、`--line-strong` 26%，用 `color-mix(in oklch, …)` 算出来 | `:37-38` |
| 字号刻度 | `--fs-display`（clamp 26–38px）/ xl 20 / lg 16 / body 14.5 / sm 13 / xs 12 / micro 11 | `:41-47` |
| 字体 | 正文 `"Segoe UI Variable Text", "Noto Sans SC", "Microsoft YaHei UI", system-ui`；代码 `ui-monospace, "Cascadia Mono", …` | `:49-50` |
| 圆角 | 8 / 12 / 16 / 22 / pill | `:52-56` |
| 间距 | `--pad-page: clamp(18px, 3.2vw, 44px)`、`--rail-w: 276px` | `:58-59` |
| 阴影 | 只有 `--shadow-float`，**只给浮层**（dialog/toast/移动端抽屉） | `:61-62` |
| 动效 | `--ease: cubic-bezier(.2,.8,.2,1)`、`--dur: 180ms` | `:64-65` |
| 行长 | `--measure: 68ch` | `:67` |

五条自我约束写在文件头（`style.css:4-11`）：一个强调色、细线代替阴影、两种字体、`light-dark()` 只写一次、无信息作用的动效不加。

亮暗两套**只写一遍**：所有颜色都是 `light-dark(亮, 暗)`，跟着 `<html style="color-scheme">` 走（`app.js:1565`），`index.html:7` 的 `<meta name="color-scheme" content="light dark">` 保证首屏不白闪。`style.css` 里没有一条 `@media (prefers-color-scheme)` —— grep 命中 0 次。

动效降级是全局兜底：`@media (prefers-reduced-motion: reduce)` 把 `animation/transition` 压到 1ms 并关掉 `scroll-behavior`（`style.css:1119-1127`），View Transition 也单独关一次（`:1131-1133`）。

---

## 4. 关键交互（都能在截图里看到）

| # | 行为 | 实现 | 证据 |
|---|---|---|---|
| 1 | **首页「接着上次」**：最近聊过且 `messageCount>0` 的 4 条，按最后消息时间倒序，点一下直达对话 | `app.js:283-302`；样式 `style.css:411-444` | `ui2-home-light.png`、`ui2-mobile-home.png` |
| 2 | **消息操作不占高度**：`重生成 / 从这重来 / 编辑 / 删除` 绝对定位在气泡上方 14px，`:hover` 或 `:focus-within` 才淡入 | `style.css:691-708` | `ui2-chat-light.png`（未悬浮时无按钮，正文不被挤） |
| 3 | **思考过程流式展开**：收到第一个 `reasoning` 事件就插一个 `<details open>`，摘要文字从「思考中…」变成「思考过程 · N 字」 | `app.js:644-654`；样式 `style.css:732-751` | 需要真实推理模型才看得到，假模型不吐 reasoning |
| 4 | **预算比例条**：每个分段一个 `flex` 比例的 `span`，`data-kept=0` 的段变灰，`title` 里带「段名 · tok · 丢弃原因」 | `app.js:829-846`；样式 `style.css:797-807` | `ui2-chat-light.png` 底部「提示词预算」条 |
| 5 | **看全文**：弹层里依次是「模型/估算 → ── 分段 ──（✔/✘ + 每段原文）→ ── 最终 messages ──」 | `app.js:859-885` | `ui2-prompt.png`（能看到 `✔ system_base 67 tok`、`✘ world 0 tok`） |
| 6 | **设置面板固定页头页脚**：`grid-template-rows: auto minmax(0,1fr) auto`，只有中间 `.sheet-scroll` 滚 | `style.css:958-978` | `ui2-settings.png`：底部「取消 / 保存」始终在位 |
| 7 | **字段旁来源标记**：`env:CAVEDUCK_API_KEY` → 红字「CAVEDUCK_API_KEY 覆盖」，`demo` → 「演示」，`default` → 「默认」，`file` 不显示 | `app.js:1231-1245`；样式 `style.css:335-344` | `ui2-settings.png` 的「自定义请求头」标题旁有「默认」 |
| 8 | **快速配置 chips**：9 个网关预设，点一下把协议/地址/模型/请求头一起填好，并把来源标成 `draft` | `app.js:1253-1259, 1323-1332`；数据 `src/providers/gateways.js:8-90` | `ui2-settings.png` 顶部一排 chip |
| 9 | **拉取列表**：模型框旁边一颗按钮，成功塞 `<datalist>`、失败把原因写在框下面 | `app.js:1352-1388` | `ui2-settings.png` 的「拉取列表」 |
| 10 | **key 不清空就不覆盖**：输入框 `type=password` 且默认空，占位符显示打码值；点「清除」才显式发 `apiKey: ''` | `app.js:1299-1300, 1416-1418`；服务端 `src/server/app.js:298-299` | `ui2-settings.png` 里 `sk-5••••4ffb（已保存，留空不改）` |
| 11 | **编辑器 14 项导航**：基础字段 + 12 段 + 状态栏，每项带「字数 / 已启用」计数；顶部「未保存」pill 与「保存」禁用态 | `app.js:1037-1042, 1060-1073`；`index.html:180-181` | `ui2-editor.png` |
| 12 | **移动端抽屉**：≤900px 时左栏变 `position: fixed` + `translate: -100%`，`body.rail-open` 滑入，遮罩 `.scrim` 点击关闭 | `style.css:1031-1045`；`app.js:145-155, 1469` | `ui2-mobile-home.png`、`ui2-mobile-rail.png`（抽屉 320px + 右侧遮罩） |
| 13 | **移动端对话/编辑器藏掉全局条**：这两个视图自带页头，`body[data-view=chat|editor] .mobilebar { display: none }` | `style.css:1068-1069` | `ui2-mobile-chat.png` |
| 14 | **主题三态**（自动/亮/暗），切换包在 View Transition 里；`?theme=dark` 只影响这一次渲染、不写 localStorage | `app.js:1560-1586` | 所有 `-dark` 截图 |
| 15 | **共享元素过渡**：卡缩略图 → 对话头像用同一个 `viewTransitionName`，视图切换前后清理 | `app.js:165-185`；`style.css:1129-1133` | 只能在浏览器里看 |
| 16 | **a11y**：skip-link（`index.html:12`，`:focus` 才出现见 `style.css:111-117`）、可见焦点环（`:92`）、消息区 `role="log" aria-live="polite"`（`index.html:141`）、三个原生 `<dialog>` 带 `closedby="any"`、图标按钮都有 `aria-label` | `index.html` 全文 | — |

---

## 5. 怎么验证

### 5.1 起服务 + 截图

```powershell
cd C:\Users\whp18\dev\caveduck-platform
npm run start:fake            # 另开一个窗口；或 npm start 用真模型
node tools/shot.mjs --url http://127.0.0.1:8787/ --out docs/shots/check-home.png --viewport 1440x900
node tools/shot.mjs --url http://127.0.0.1:8787/ --out docs/shots/check-chat.png --viewport 1440x900 --dark
node tools/shot.mjs --url "http://127.0.0.1:8787/#/chat/<CHAT_ID>" --out docs/shots/check-mobile.png --viewport 390x844 --scale 2 --full
```

`tools/shot.mjs` 是本轮新增的零依赖截图工具（`npm run shot` → `node tools/shot.mjs`）：只用 Node 24 内置的全局 `WebSocket` 讲 CDP，驱动系统已装的 Edge（`--headless=new`），每次调用独立 `user-data-dir`，结束 `Browser.close`，不听话就 `taskkill /T /F`（`tools/shot.mjs:21-22, 44-51`）。

| 选项 | 作用 |
|---|---|
| `--url` / `--out` | 必填 |
| `--viewport 1280x900` | 视口（默认 1280x900） |
| `--scale 1\|2` | deviceScaleFactor |
| `--dark` | `Emulation.setEmulatedMedia` 改成 `prefers-color-scheme: dark` |
| `--full` | 整页（临时拉高视口） |
| `--pre-wait` / `--wait` | 导航后、点击后分别等多久 |
| `--click "<选择器>"` | 可重复，按顺序点 |

输出：stdout **一行 JSON**（`ok` / `bytes` / `consoleErrors` / `pageErrors` / `distinctColors` / `blank`），退出码 0 正常、1 有页面错误、2 工具自身失败（`tools/shot.mjs:15-19`）。

**门禁**：`consoleErrors` 与 `pageErrors` 必须是空数组，且截图 > 20KB（工具不替你判大小，见 `tools/shot.mjs:29`）。

### 5.2 截图矩阵（`docs/shots/`）

| 文件 | 尺寸 | 内容 | 核对 |
|---|---|---|---|
| `ui2-home-light.png` | 1440×900 | 卡库 + 「接着上次」两张卡 + 书架 | 已核对 |
| `ui2-home-dark.png` | 1440×900 | 同上的暗色 | 已核对 |
| `ui2-card-light.png` | 1440×900 | 角色页：立绘 + 标签 chips + 开始对话/编辑 + 会话 + 档案 | 已核对 |
| `ui2-chat-light.png` | 1440×900 | 对话：状态栏摘要一行、用户气泡、助手正文、底部预算条 | 已核对 |
| `ui2-chat-dark.png` | 1440×900 | 同上的暗色 | 未逐张目视（同结构） |
| `ui2-settings.png` | 1280×900 | 设置弹层（亮）：快速配置 chips、接口、请求头、固定页脚 | 已核对（本轮重拍） |
| `ui2-settings-dark.png` | 1280×900 | 同上的暗色 | 已核对（本轮重拍） |
| `ui2-editor.png` | 1440×900 | 编辑器：14 项导航 + `0/12 段已填` + 保存按钮 | 已核对 |
| `ui2-memory.png` | 1440×900 | 记忆弹层：`未压缩 4/24 条`、立即压缩、类型 + 添加 | 已核对（本轮重拍） |
| `ui2-prompt.png` | 1440×900 | 检查器：预算 12000 · 估算 2241 · 历史 4/4 + 分段 ✔/✘ | 已核对 |
| `ui2-mobile-home.png` | 780×1688 | 390×844 @2x：移动端首页 | 已核对 |
| `ui2-mobile-chat.png` | 780×1688 | 390×844 @2x：移动端对话 | 已核对（本轮重拍） |
| `ui2-mobile-rail.png` | 780×1688 | 390×844 @2x：抽屉拉出 + 遮罩 | 已核对 |

本轮重拍的 4 张（旧图与文件名不符：`ui2-settings*.png` 其实没截到弹层，`ui2-memory.png` / `ui2-mobile-chat.png` 是暗色但名字没带 `-dark`）：

```powershell
node tools/shot.mjs --url "http://127.0.0.1:8787/#/" --out docs/shots/ui2-settings.png --viewport 1280x900 --pre-wait 700 --click "#open-settings" --wait 700
node tools/shot.mjs --url "http://127.0.0.1:8787/#/" --out docs/shots/ui2-settings-dark.png --viewport 1280x900 --dark --pre-wait 700 --click "#open-settings" --wait 700
node tools/shot.mjs --url "http://127.0.0.1:8787/#/chat/<CHAT_ID>" --out docs/shots/ui2-memory.png --viewport 1440x900 --pre-wait 1100 --click "#open-memory" --wait 800
node tools/shot.mjs --url "http://127.0.0.1:8787/#/chat/<CHAT_ID>" --out docs/shots/ui2-mobile-chat.png --viewport 390x844 --scale 2 --full --pre-wait 1100 --wait 500
```

四次输出的 `consoleErrors` / `pageErrors` 都是 `[]`，`blank:false`。

### 5.3 手工点一遍（30 秒）

1. 开首页 → 点「接着上次」第一张卡 → 应直接进对话，头像有一次过渡。
2. 浏览器后退 → 回首页；再点同一张卡的封面 → 进角色页（不是抽屉）。
3. 对话页把鼠标移到任意一条消息上 → 上方浮出操作按钮，正文不跳。
4. 展开「提示词预算」→ 一条彩色比例尺 + 明细；点「看全文」→ 弹层里出现「── 分段 ──」。
5. 右下「模型」→ 弹层出现，滚到底部「保存」始终可见；点某个 chips → 协议/地址/请求头一起变。
6. 把窗口拖到 900px 以下 → 左栏收成抽屉；点遮罩关闭。

---

## 6. 已知取舍

| 取舍 | 说明 | 位置 |
|---|---|---|
| 没有虚拟滚动 | 消息全量渲染（`chats.detail` 最多取 200 条），几百条以内没问题，上千条会卡 | `src/service/chat.js:127`；`app.js:546` `renderMessages()` |
| 没有暗色图片适配 | 立绘/头像是原图直接显示，暗色下偏亮；没有加滤镜或第二套素材 | `style.css` 无 `img` 的暗色规则 |
| `?theme=` 只给截图/回归用 | 只改这一次渲染，不写 localStorage；正常用户走「自动/亮/暗」三态 | `app.js:1580-1585` |
| token 源在 CSS 里 | 早期设想的 `web/tokens.json` 单源没有接上（0 引用），现在 `style.css:14-68` 就是源；改颜色改这里 | — |
| CSS 有重复块 | `@media (max-width: 560px)` 里（`style.css:1072-1117`）重复了一遍 `.recent*` 规则，效果无害（同值覆盖），属于可清理的死代码 | `style.css:1075-1108` |
| 移动端隐藏「记忆」按钮 | ≤560px 时 `.chat-actions #open-memory { display: none }`，手机上进不去记忆面板 | `style.css:1111` |
| 「编辑」入口在角色页 | 编辑器不在对话页；从对话回角色页要多一步 | `index.html:96`、`app.js:354` |
| 没有骨架屏 | 数据回来前是「载入中…」/「正在读取…」文字 | `app.js:473`、`index.html:66` |

没做的事：动画的 `View Transition` 只在 Chromium 生效（其他浏览器直接切，`app.js:170` 有降级）；没有暗色/亮色分别的插图；没有键盘快捷键面板（只有 Enter / Shift+Enter / Esc）；没有界面内的「导出诊断包」。
