# 交接 · M15–M16 收口（Tavo 全量对齐 + 故事助推器 + Caveduck 富媒体本地化与多图回复）

## 状态

M0–M14 ✅ · **M15–M16 收口 ✅**（含 Group 1–4 全部 Tavo 对齐能力、`tavern-home` 加固移植、Caveduck 多图/视频/富文本本地化、故事助推器 `storyBooster` 与多图情境回复 `multiImageReply`）

仍故意未做：`web/style.css` 外部自定义主题 CSS 注入（内置四套固定主题：微光烟熏 / 暖纸阅读 / 极简炭黑 / 深夜书房）；千条以上长历史虚拟滚动（已有分页向上加载）。

```
npm test            → 507 项全绿（M0–M16 + providers：42 + 71 + 58 + 38 + 43 + 28 + 19 + 14 + 38 + 15 + 13 + 5 + 44 + 11 + 24 + 17 + 13 + 14）
npm run start:fake  → 演示模式（默认 8787，占用时自动顺延 8788..8798，支持 --port）
npm start           → 真模型（已导入 OpenCode Go，默认 glm-5.3，支持单会话切 muse-spark-1.3-contributor）
node src/cli/import.js --pull <url|platform:id> --with-logs
npm run shot -- --url http://127.0.0.1:8788/ --out docs/shots/x.png
```

远端：`https://github.com/whp233/caveduck-platform`（private，提交后 `git push` 即可）。
文档：使用说明 `docs/07-usage.md` · 界面取舍 `docs/08-ui-pass.md` · M7 `docs/11-m7-report.md` · 界面重做 `docs/12-ui2-report.md` · Tavo 对标 `docs/13-tavo-parity.md` · M11–M13 `docs/14-m11-m13-report.md` · 红队报告 `docs/notes/m7-review.md`。

## 这一轮做了什么（M15）

### 1. `tavern-home` 加固移植与 TavoJS 兼容性
- **ReDoS 护栏 & 零 eval 条件求值**：`src/core/regex.js` 新增 `isPatternUnsafe()` 拦截危险嵌套量词回溯规则；`src/core/conditionExpr.js` 实现零 `eval` 白名单比较与逻辑求值器（阻止 `__proto__` 访问）；`src/core/lorebook.js` 支持词条 `condition` 字段；`src/core/macros.js` 新增 `{{group}}` / `{{getvar::}}` / `{{getglobalvar::}}` / `{{random::}}` / `{{roll::}}` / `{{#if}}`（且修复 `applyMacros` 扩散丢非枚举内部状态问题）。
- **流式协议韧性与重试**：`src/core/text.js` 提供 `isPlaceholderKey()`、`scrubLoneSurrogates()`、`createLiteralThinkingSplitter()`（跨 chunk 精确拆分 `<thinking>`/`<think>` 标签，覆盖 OpenAI / Anthropic / Gemini）；`src/providers/openai.js` 容忍 `[DONE]` 之后的 DeepSeek/OpenRouter 尾包 `usage`/`cost` 统计块，并用 `finish_reason === 'length'` 标注截断；`src/core/retry.js` 为瞬态 429/5xx/网络抖动提供指数退避重试（默认上限 2 次）。

### 2. 数据迁移 v5 · 预设包 · 快捷回复 · 全局会话 · 群聊 · 导演层
- **SQLite 迁移 v5（`src/store/db.js`、`src/store/extras.js`、`src/service/backup.js`）**：扩展 `chat.is_group`、`chat.group_mode`、`message.character_id`、`message.speaker_name`，新增 `chat_member`、`prompt_preset`、`quick_reply`、`variable`、`mcp_server`、`plugin` 表，`restoreBackupZip` 全表原子恢复同步覆盖 v5。
- **ST 预设包与快捷回复**：`src/core/promptPresets.js` 解析 SillyTavern `prompts[]` + `prompt_order[]`，内置 `builtin-default` 与 `builtin-novel-direct`（「默认·小说直写」），支持会话级切换；扩展中心管理快捷回复并在输入框上方展示 `#quick-replies-bar` 与 `/命令` 触发。
- **全局会话管理（`#/chats`）**：支持按关键词、角色、单聊/群聊类型与置顶筛选全部会话。
- **群聊与导演层**：`src/core/group.js` + `src/store/chats.js` 支持 `natural` / `all` / `manual` / `smart` 四种回复挑选模式、静音过滤、`@点名` 与 `/turn` 接话（至少保留 1 名成员保护）；`src/core/director.js` + `src/service/director.js` 支持 `hold` / `balanced` / `push` 节奏的 JSON 节拍规划与启发式回退（关闭时不改变 M14 的 10 段基准 `SEGMENT_ORDER`）。

### 3. 多模态输入 · 表情差分 · 生图 · 翻译 · 独立 TTS
- **多模态与视觉转述**：`POST /api/uploads` 存本地图片与文本附件，三家 provider（OpenAI `image_url` / Anthropic `image` / Gemini `inlineData`）统一投递，并支持 `visionMode: auto | native | caption`。
- **表情差分与生图/翻译/TTS**：`src/core/expressions.js` + `src/service/library.js` 在导入 CHARX 时自动提取 `expressions/` 差分立绘并在对话头部与气泡 `[mood:...]` 间切换（编辑器新增「表情差分」「音色设置」页签）；`src/service/image.js` 实现 `/imagine` 本地 SVG 预览与 OpenAI Images；`src/service/translate.js` 提供消息内联翻译；`src/service/tts.js` 按对白引号/代码块/标签规则清洗后调用 `/api/tts/speak` 并绑定角色音色。

### 4. 通用 URL 导入 · 工具调用 · MCP · `.tpg` JS 插件沙箱
- **通用 URL 卡站导入**：`src/core/universalImport.js` + `src/service/puller.js` 在不破坏裸 UUID 报错的前提下识别 Chub API、JanitorAI/网页 `__NEXT_DATA__` 与 OpenGraph 元数据、直接 `.png`/`.charx`/`.json` 链接，遇到 Cloudflare/CAPTCHA 时原样透传阻断状态而不做任何绕过。
- **工具调用与 MCP**：`src/service/tools.js` + `src/service/mcp.js` 为三家模型提供统一 function calling 循环（含骰子/记忆/世界书/状态/变量/受控公网 `web_fetch`/可选 Tavily 搜索，最多 4 轮），支持外部 HTTP JSON-RPC / Stdio MCP Server，并暴露本地 MCP Server（`POST /mcp`）。
- **`.tpg` 插件沙箱**：`src/service/plugins.js` 基于 `node:vm` 隔离运行脚本（500ms 超时、无 `fs`/`process`/`require`），实测通过原生包 [choice-deck-1.0.0.tpg](file:///C:/Users/whp18/dev/choice-deck-1.0.0.tpg) 导入、`zh-CN` 本地化解析及前端 `#choice-deck-bar` 选项渲染。

### 5. M16 Caveduck 富媒体本地化 · 故事助推器 · 多图情境回复
- **Caveduck 富媒体本地化（`src/core/mediaAssets.js` / `puller.js` / `library.js` / `tests/m16.mjs`）**：抓取 Caveduck 公开卡时完整抽取封面 4 形态（MP4/WebP/GIF）、`details.expressions[]`（含 `imageNameInternal` 语义描述与视频/海报）以及正文 HTML 内嵌图与 `source_html`，按计划并发下载至 `data/assets/chars/<id>/` 并改写 HTML 本地链接；CHARX 导出/导入对称打包 `assets/expressions/` 与 `assets/scenes/`。
- **故事助推器（`storyBooster`）**：对齐 Caveduck「使用故事助推器」布尔开关（`src/core/knobs.js`、`#pref-story-booster`、`/booster` 指令），不额外请求规划模型、零延迟直接往写作规则与 `post_history` 注入破局推进指令；默认 `false` 不污染基线。
- **包含多张图像的回复（`multiImageReply`）**：`src/core/expressions.js` + `/api/characters/:id/scene-media` + 编辑器「情境多图 / CG 库」；自动汇总角色专属情境图、Caveduck `media.expressions` 语义描述与情绪差分图，在开启时允许模型按段落输出多枚 `[img:tag]`（并支持关键词启发式补充）于气泡段落下方内嵌渲染图片或静音循环 MP4。

## 这一轮之前（Batch 1+2 + M14）

### Batch 1+2 审查修复与基线固化
- **分页与安全**：`GET /api/chats/:id/messages?beforeId=&limit=` 历史向上分页（修复无 `beforeId` 时跳过首条）；`askConfirm()` 替换原生 `confirm()`；`sanitizeWidgetHtml()` 阻断外部状态栏 XSS；轻量安全 Markdown + RP 对白渲染；`streamSse` 传递 `AbortSignal` 与 `!res.destroyed` 守卫；`/api/decision/test` 与 `/api/settings` 跨源凭据/打码保护（含 `auxApiKey`）。
- **双区段 KV-Cache 提示词管线**：`promptCacheMode: 'off' | 'auto'` 将动态 `lorebook` / `retrieval` 后移至历史尾部，`toAnthropicMessages` 注入双 `ephemeral` 断点；**修复 Anthropic 缓存模式 + 续写 prefill 丢结尾 bug**（`buildPrompt` 在 `allowEmptyInput` 且末条为 `assistant` 时把尾段系统提示置前，且 `toAnthropicMessages` 保证 `tailSystem` 不追加到 `assistant` 之后）。
- **辅助小模型路由**：`resolveAuxSettings` 支持 `auxModel / auxProvider / auxBaseUrl / auxApiKey`，摘要压缩与状态栏补抽可走低成本小模型，跨源不透传主 key。
- **界面清理**：去掉设置分组标题「（Batch 2）」，清理无效 `#open-derive` 监听，续写流补上 `reasoning` 实时展示。

### M14 补齐功能
- **正则四作用域与去重**：`src/core/regex.js` 新增 `user` / `char` / `reasoning` / `lorebook` / `all` 作用域、ST `placement`（1/2/5/6）与 `trimStrings` 映射、`dedupeRegexRules` 卡级+全局去重，以及设置文本框 `[display|char/gi]` 往返保真。
- **世界书条目向量化 + 旧模型清理**：迁移 **v4** 放宽 `embedding.owner_kind` 至 `('message', 'memory', 'lore')`；`VectorService.indexLore` / `searchLore` 对非恒常世界书建向量并在 `planRetrieval` 语义激活；`POST /api/vector/prune` + 设置页「清理旧模型索引」。
- **聊天记录导入 UI / `.txt` 导出 / 克隆 / 统计**：角色页「导入记录」按钮 + 拖拽 `.jsonl` 导入；`GET /api/chats/:id/export?format=txt`；`GET /api/chats/:id/stats`；`POST /api/chats/:id/clone`（支持截断到某条消息克隆时间线）。
- **应用内完整备份与恢复**：`src/service/backup.js` + `GET /api/backup` / `POST /api/backup/restore`，使用零依赖 zip + SQLite `VACUUM INTO` + `ATTACH DATABASE` 单事务热恢复（Windows 下无需停服关句柄）。
- **思考过程开关 & 朗读**：会话偏好弹窗与 `/thinking` 指令支持一键隐藏/显示思考过程；助手消息悬停栏集成浏览器原生 Web Speech「朗读」。

## 这一轮做了什么（M11–M13）

### M11 向量记忆 + 决策模型

| 事项 | 结论 |
|---|---|
| embedding 端点 | `.../openai/v1/embeddings`（OpenAI 兼容）；`baseUrl` 空时复用聊天 base；端点自动推导 |
| 索引 | 增量、可中断（每轮后台 96 条）、按模型分区、正文指纹失效；`embedding` 表迁移 v3 |
| 召回 | 决策规划 → FTS + 向量 → RRF；`retrieval` 优先级 82 > `history` 80；命中截断 300 字 |
| 决策协议 | System One `POST {base}/systemone`；`/chat/completions` 对 decision 模型返回 400 `ModelProtocolUnsupported`（实测） |
| 真机 | qwen3-embedding-8b 4096 维 / 80 条 11.9–18.4s；gemini-decision-1 791ms，need_memory 0.90 / ooc 0.01 / intent act 0.99 |

### M12 Caveduck 快速抓卡

- `listRecent` 0 基分页 + 多语言取值（不再 `[object Object]`）。
- `_pullCaveduckSession` 保留 widget / dice / expressions / world uuid；`parseCaveduckDebug` 产出 `suggestedPersona`。
- 有 Cookie 时角色链接自动升级 `last-chat-session` → debug，失败静默回退。
- `pullChatlogs` 0 基分页（≤200 页）+ `importCaveduckTurns` 逐轮写状态 / 摘要 / 压缩进度。
- `searchCards` / `browseCards` 站内搜卡与热门榜，UI 顶部直接搜。

### M13 Tavo P0 补齐

- 宏：`{{char}}` `{{user}}` `{{description}}` `{{personality}}` `{{scenario}}` `{{persona}}` `{{input}}` `{{lastMessage}}` `{{time}}` `{{date}}` `{{weekday}}` `{{isotime}}`。
- 卡级 `post_history_instructions` 拼在状态协议之后。
- 正则改写：全局规则（设置面板一行一条）+ 卡自带 `regex_scripts`，prompt 侧生效，非法正则跳过。
- 聊天记录：JSONL 导出（ST 可读）+ 导入（兼容 ST 字段），对话页右上角「导出」。

## 这一轮做了什么

### M7：设置优先级 + 自定义请求头 + 拉模型列表（commit `41826f3`）

| 事项 | 结论 |
|---|---|
| 事故 | 「填了 key 还走本地假模型」。两个入口：旧 `--fake` 往环境里写 `CAVEDUCK_PROVIDER=fake`；旧 `runtimeSettings` 无条件用环境变量覆盖文件 |
| 新优先级 | 默认 < 演示（`--fake`）< 设置文件 < 环境变量（**只填空缺**）；`CAVEDUCK_ENV_FORCE=1` 才强制 |
| F1 | `chat.runtime()` 的 `{...a,...b}` 丢 meta → 改用 `mergeSettings()`（`src/service/settings.js:231-241`） |
| F2 | `--fake` 下保存会把 `provider:'fake'` 焊进文件 → 基底不带 demo 层 + 稀疏落盘 + 前端不提交 demo 值 |
| F3 | `POST /api/models` 把已存 key 发到任意 baseUrl → 同源才带 key，换地址又没带 key 直接 400 |
| 安全闸 | Host 白名单（403）+ 强制 `application/json`（415） |
| 新能力 | 9 个网关预设、自定义请求头（小写/ASCII/禁跳数头/≤40 个）、拉模型列表（三家差异在 `src/providers/models.js`）、字段旁来源标记 |

细节与手验命令：`docs/11-m7-report.md`。

### UI2：界面重做（commit `f075948`，截图 `8729d24`）

四视图（`#/` 书架、`#/c/:id` 角色页、`#/chat/:id` 对话、`#/edit/<id>` 编辑器）+ 左栏索引，**详情抽屉删除**。
设计系统在 `web/style.css` 顶部四套主题 token（语义 token 不变，只换调色板；正文 16.5px / 1.92 行高、680px 阅读列、细线代替阴影、`prefers-reduced-motion` 全分支）。
新截图 `docs/shots/ui2-*.png`；`tools/shot.mjs` 是零依赖无头 Edge 截图 + 控制台回归工具（`npm run shot`）。细节：`docs/12-ui2-report.md`。

## 现在能干什么

- 卡：导入（PNG / CHARX / JSON）、列表、详情、搜索、复制、删除、三种格式导出
- 会话：多会话、流式、可停止（半截入库）、首条话自动定标题、首页「接着上次」直达最近 4 个会话
- **改与重来**：重生成（整轮 / 从某条用户消息起）、续写（prefill 拼接）、原地编辑、删除、提示词全文检查器
- 状态栏：`extensions.widget` 三件套；校验、补抽、模板渲染、默认收起成一行摘要
- 记忆：滚动摘要 + 锁定笔记 / 事实 / 角色状态面板
- 模型：三家协议 + 9 个网关预设 + 自定义请求头 + 拉模型列表；设置值不会被环境变量或 `--fake` 悄悄压掉
- 界面：四视图、四主题、View Transitions、移动端抽屉、a11y

## 关键实现决定（别推翻）

1. 九段管线固定顺序，裁剪只按优先级；历史是唯一允许部分保留的段。
2. `post_history` 独立成最后一条 system（状态协议遵从率 83% vs 60%）；**续写时跳过**，否则破坏 prefill。
3. 模板归作者、值归模型；校验宁可丢不可写坏；`raw` 与 `body` 分存。
4. 记忆靠 `compacted_through_id` 进度标记，消息永不删；压缩失败不推进标记。
5. **回滚必须重放状态**（`_afterRollback`）：删消息后把剩余 `state_patch` 按序重放，并把压缩进度夹到现存最大 id。
6. provider 只认事件契约（delta / reasoning / usage / done）。
7. 前端动作完成后统一 `refreshChat()`，DOM 以服务端为准，不手写增量补丁。
8. **设置文件赢过环境变量**：`sources` / `explicit` 挂在不可枚举 `Symbol` 上，任何合并都必须走 `mergeSettings()`，不要用对象展开。
9. **落盘要稀疏**：`saveSettings` 只写「本来就有的 + 这次改的」键，否则「没配过 provider 所以走演示模式」这类判断永久失效。
10. **凭据只发给同一个源**：`/api/models` 的草稿 `baseUrl` 换源时不带已存 key（`src/server/app.js:316-323`）。
11. **演示模式只影响读**：`--fake` 只作为最低优先级的默认值，绝不写进文件、前端也不提交 demo 值。

## 三家云酒馆逆向调研（2026-11-27–28 收口，research/）

- `research/eden-chat.md` — EdenChat（eden-chat.com）：**提示词 12 段名实证**（`systemInstruction…slashCommand`）、cache 锚点矩阵（`anchor4/6-lorebook-tail`）、`GET /api/works/<uuid>/jsx-components`（匿名 200 编译 JSX 状态栏）、登录态 200 实测 `/api/user/chat-history` 与 `/api/conversations/<id>`（`memory_interval_turns: 5`、`thinking_tokens_by_model`、`anti_impersonation_enabled` 等全字段）、`/api/messages` `character_counts_breakdown`、`triggerMode: always|keyword`（≤30 词）笔记契约；（`/api/chat-stream` 仅受余额 `30 < 41.77` 阻断）
- `research/dzmm.md` — dzmm.ai=lumivale.xyz：五层流水线、**assistant-prefill 续写提卡法**（已验证，桃枝儿证据卡）、卡=分层设定文档 10 段（写卡模板活样本）、13 请求/窗口 418 限速
- `research/caveduck.md` — 公开 API `/api/character/<uuid>` 200；登录态 `chat/recent-chats`、`chat/chat-session/<uuid>`、`chat/debug/<uuid>`（**非管理员 200 直吐 `prompts.world_scenario/char_persona/secrets/user_note` + `rag.examples`**）；`open-stream` 要求 `query: {"text"}` 与 `originModelId`，三旋钮默认值 `positive_bias_level="default"`、`user_impersonation_level="moderate"`、`context_relay_mode="off"`
- `research/comparison.md` — 三家对照 + 本地差距清单（P0/P1/P2）+ 段映射表；需求「聊天记录反推卡」的三通道优先级：公开/个人 debug 直拉 > prefill 续写 > 聊天记录归纳

## M8–M9 新增交付（2026-11-28）

1. **三平台解析与只读拉取器（`src/core/derive.js` / `src/service/puller.js` / `POST /api/characters/pull` / CLI `--pull` / UI「三平台在线拉取」）**
   - **Caveduck**：匿名直拉 `/api/character/<uuid>`（`details_translated['zh-hans']` + HTML 清理 + 多开场白 + `creator_widget_*`），以及凭用户自有 Cookie 直拉个人会话 `/api/chat/chat-session/<uuid>` + `/api/chat/debug/<uuid>` 抽取 `world_scenario` / `char_persona` / `secrets` / `rag.lores`。
   - **EdenChat**：匿名直拉 `/api/works/<uuid>` + `/jsx-components`（静态解析 Babel 函数签名 props 生成标准 JSX 示例标签），自动转入 `start_scenarios` 多开场白、登场角色世界书与 `recommended_personas`；支持凭 Cookie/Token 拉取个人会话及 `user/note-groups`。
   - **DZMM.ai**：支持 `chat.getMessages` tRPC 记录直拆、分层设定 10 段模板识别/生成，以及凭用户自有凭据执行受控 `assistant-prefill` 设定提取并透传 `418 captcha_required`。
2. **提示词与管理全链路补齐**
   - `buildPrompt` 支持 `lorebookPosition`（`before_char` 默认 | `after_history` 对齐 Eden `lorebook-tail` 锚点）。
   - 玩家人设 `/api/personals` + 左栏「人设」弹窗 + 偏好设置单会话切换；共享世界观左栏「世界」词条编辑器弹窗。
   - 修复 `library.create({ worldId, avatar })` 丢参、`ChatService.providerFor(settings)` 按会话路由模型、`branchReply` 流式思考块显示，以及 `usage.prompt_tokens` 分段占比估算与端口自动顺延（`8787`–`8798`）。

## 冷启动检查

```powershell
cd C:\Users\whp18\dev\caveduck-platform
npm test                 # 351 项
npm run start:fake       # 打开 8787 点两下
git log --oneline -5
```

## 已完成（上一轮的下一步，已交付）

- ✅ 多 provider 原生接口（Anthropic / Gemini）
- ✅ 卡编辑器（12 段表单 + 状态栏字段编辑）
- ✅ reroll / 续写 / 改历史后重生成 / 提示词全文检查器
- ✅ 界面整备（design token / 四主题 / 动效 / a11y）
- ✅ 设置优先级修正 + 自定义请求头 + 拉模型列表 + 网关预设
- ✅ 零依赖无头截图工具 `tools/shot.mjs` 与界面截图
