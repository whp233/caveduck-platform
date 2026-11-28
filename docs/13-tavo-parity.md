> 调研日期：2026-11-28 · 目的：回答「凡是常见酒馆软件要有的东西我们都有」还差什么

> 口径：Tavo 只写官方文档 / 商店页能交叉证实的；查不到的单列「待验证」。本地能力以当前仓库源码与测试为准，不沿用旧文档的「未做」清单（`docs/07-usage.md:195-201` 已过期）。P0 四项已在 M13 补齐，第 4 节保留原始评估并标注落地文件。

## 1. Tavo 是什么

Tavo 是 Bitbear 做的**本地优先 AI 角色扮演前端**：Android / iOS App，用户自带 API key 直连模型（BYOK），数据（卡、聊天、API key）存在本机；卡导入兼容 SillyTavern / Chub / JanitorAI / Pygmalion 等，功能集接近桌面酒馆（SillyTavern 类）：群聊、世界书、长期记忆、正则、宏、主题、TTS、生图、插件与 MCP。Play 商店页标「所有功能完全免费」，AppBrain 记录「No ads」；Google Play 100K+ 安装（AppBrain 估算 180K），App Store 也有独立版本。

来源：
- 官方文档首页：<https://docs.tavoai.dev/en/>（"chat application designed specifically for AI role-playing"、卡导入、群聊、主题、预设）
- Google Play：<https://play.google.com/store/apps/details?id=app.bitbear.tav>（免费、无广告、BYOK、本地存储、功能清单）
- AppBrain：<https://www.appbrain.com/app/tavo-ai-roleplay-frontend/app.bitbear.tav>（180K 安装、App Store 版本、免费/无广告、版本 1.12.0）

## 2. Tavo 功能清单（带来源）

已证实 **31 条**核心功能：

| 功能 | 说明 | 来源 |
|---|---|---|
| 角色卡导入 | PNG / JSON / CHARX；Spec V1/V2/V3；可从文件或相册导入 | [Play 商店](https://play.google.com/store/apps/details?id=app.bitbear.tav)、[Characters 文档](https://docs.tavoai.dev/en/guides/bots/) |
| 角色卡 URL 导入 | 粘贴单条角色链接导入；私有/未授权卡可能失败 | [Characters 文档](https://docs.tavoai.dev/en/guides/bots/) |
| 角色卡导出 | `tavo.character.export` 支持 object / JSON / PNG | [TavoJS API](https://docs.tavoai.dev/en/guides/javascript-api/) |
| 角色字段与多开场白 | description、first message、alternate greetings、group-only greetings、personality、scenario、mes example、nickname、tags、creator notes、source、main prompt、post-history instructions | [角色创建文档](https://docs.tavoai.dev/en/guides/bots/create/)、[TavoJS Character 字段](https://docs.tavoai.dev/en/guides/javascript-api/) |
| Persona | 多套用户人设，可设默认、按会话切换；有头像与排序 | [TavoJS Persona](https://docs.tavoai.dev/en/guides/javascript-api/) |
| 群聊 | 自然/全员回复/指定发言/上下文选人四种模式；成员增删、静音；上下文选人可配独立 API 与提示词 | [Group Chat](https://docs.tavoai.dev/en/guides/chat/group-chat/) |
| 会话管理 | 按角色筛选、重命名、置顶、统计（陪伴天数/双方消息数/总字数）、重启、克隆、删除 | [Chat Operations](https://docs.tavoai.dev/en/guides/chat/chat-actions/) |
| 消息操作 | 编辑、删除、消息变体（重 roll）、切换变体；变体历史不随聊天导出/备份保留 | [TavoJS Messages](https://docs.tavoai.dev/en/guides/javascript-api/) |
| 聊天记录导入导出 | 导入 `.jsonl` 历史并匹配角色；导出 `.txt` / `.json`；TavoJS 也有 JSONL 导入导出 | [Import & Export](https://docs.tavoai.dev/en/guides/chat/history/) |
| 世界书 | 关键词/常驻/次级键；独立条目管理；条目可向量化、批量重建索引 | [Lore Book](https://docs.tavoai.dev/en/guides/lore-book/)、[Play 更新日志](https://play.google.com/store/apps/details?id=app.bitbear.tav) |
| 长期记忆 | 每 10 条消息自动摘要、手动摘要、`_memories` 向量集合可读写 | [Long Memory](https://docs.tavoai.dev/en/guides/long-memory/)、[Vector](https://docs.tavoai.dev/en/guides/vector-memory/) |
| 预设 / Jailbreak | 提示词分段预设；社区 Preset 导入官方标注「in development」 | [Presets](https://docs.tavoai.dev/en/guides/preset/)、[文档首页](https://docs.tavoai.dev/en/) |
| 正则 | 作用域 user/char/reasoning/lorebook；时机 display/send/receive；支持 trim、捕获组、模板 | [Regex](https://docs.tavoai.dev/en/guides/regular/) |
| 宏 | `{{char}}` `{{user}}` `{{group}}` `{{persona}}`、卡字段、消息、日期时间、随机/骰子、聊天/全局变量、`{{#if}}` | [Macros](https://docs.tavoai.dev/en/guides/supported-macros/) |
| EJS 模板 | 在任意提示词字段里写 `<% %>`，支持循环、比较、读写变量 | [Macros 页的 EJS 入口](https://docs.tavoai.dev/en/guides/supported-macros/) |
| 主题 | 背景、气泡、字体、头像、输入区；custom CSS / custom JS；`.thm` 导入导出 | [Themes](https://docs.tavoai.dev/en/guides/theme/)、[TavoJS Theme](https://docs.tavoai.dev/en/guides/javascript-api/) |
| 状态栏 / HTML 渲染 | 商店页明列 Status bars；主题含 `statusBar` 样式；支持 HTML / CSS 渲染 | [Play 商店](https://play.google.com/store/apps/details?id=app.bitbear.tav)、[Themes](https://docs.tavoai.dev/en/guides/theme/) |
| 思维链 | 显示/隐藏模型思考过程 | [FAQ](https://docs.tavoai.dev/en/qa/)、[Play 商店](https://play.google.com/store/apps/details?id=app.bitbear.tav) |
| TTS | 角色绑定音色、自动播放、后台播放、只读引号/跳过代码块/跳过标签；支持本地/离线 TTS 与讯飞 | [Voice](https://docs.tavoai.dev/en/guides/voice-connection/)、[Voice Settings](https://docs.tavoai.dev/en/guides/voice-connection/voice-setting/) |
| 生图 | `/imagine` 对话内生成；可再编辑、重生成、下载；生成后按模板注入聊天历史 | [Image Generation](https://docs.tavoai.dev/en/guides/voice-connection/image-setting/) |
| 图片发送 | 发图给角色，多模态模型先描述再注入对话 | [Image Sending](https://docs.tavoai.dev/en/guides/others/image-sent/) |
| 消息翻译 | 目标语言、独立翻译 API、翻译提示词；长按气泡翻译 | [Translation](https://docs.tavoai.dev/en/guides/chat/translation/) |
| 模型 / 提供商 | OpenAI Chat/Responses、Anthropic Messages、Gemini；自定义 API；Volink 一键配置；模型参数设置 | [API 文档](https://docs.tavoai.dev/en/guides/api-setting/)、[Tool Calling](https://docs.tavoai.dev/en/guides/tool-calling/) |
| 工具调用 / MCP | 文件存取、网页抓取、Tavily 搜索、`tavo_ask_user`、MCP 工具；支持动态工具发现 | [Tool Calling](https://docs.tavoai.dev/en/guides/tool-calling/) |
| 插件 / TavoJS | `.tpg` 插件包、hooks、变量/消息/角色/主题/正则/向量 API；需 Advanced Rendering | [TavoJS API](https://docs.tavoai.dev/en/guides/javascript-api/)、[Vector Guide](https://docs.tavoai.dev/en/guides/vector-memory/) |
| 向量记忆 / Embedding | 配置 Embedding API；本地向量集合；世界书条目向量化与批量 reindex | [Vector Guide](https://docs.tavoai.dev/en/guides/vector-memory/)、[Play 更新日志](https://play.google.com/store/apps/details?id=app.bitbear.tav) |
| Decision API | 当前版本（1.12.0）更新日志提到 `tavo.decision.evaluate()`，跨提供商做低成本判定调用 | [Play 更新日志](https://play.google.com/store/apps/details?id=app.bitbear.tav) |
| 备份 / 恢复 | 应用内完整备份（含 API key），可恢复；有备份提醒 | [App & Data](https://docs.tavoai.dev/en/guides/others/) |
| 快捷短语 / 群聊点名 | 自定义快捷输入；群聊点头像快速指定发言者 | [App & Data](https://docs.tavoai.dev/en/guides/others/) |
| 免费 / BYOK / 本地存储 | Play 标「All features are completely free!」；AppBrain 记「No ads」；卡、聊天、API key 存本机；可直连模型 | [Play 商店](https://play.google.com/store/apps/details?id=app.bitbear.tav)、[AppBrain](https://www.appbrain.com/app/tavo-ai-roleplay-frontend/app.bitbear.tav) |
| 多端 | Android（Play 100K+）；iOS（App Store 独立版本） | [Play 商店](https://play.google.com/store/apps/details?id=app.bitbear.tav)、[AppBrain](https://www.appbrain.com/app/tavo-ai-roleplay-frontend/app.bitbear.tav) |

**未能证实（放入第 6 节待验证，不计入核心功能条数）**：导演模式/节奏控制、表情图/立绘表情差分、内置社区/发现流/角色市场、订阅/付费墙、语音输入、Mac 原生客户端。

## 3. 本地平台现状

| 能力 | 状态 | 证据 |
|---|---|---|
| 卡导入（PNG / CHARX / JSON，v1/v2/v3） | ✅ 已有 | `src/core/cardio.js`；`tests/m1.mjs` §1–4；`README.md:53` |
| 卡导出（PNG / CHARX / JSON，v2/v3） | ✅ 已有 | `src/service/library.js:363`；`tests/m1.mjs` §4 |
| 12 段卡编辑器 + 世界书/开场白/状态栏编辑 | ✅ 已有 | `src/core/sections.js:11-66`；`web/app.js:1198`（renderEditor）；`tests/m5.mjs` §1 |
| 卡库搜索（名/昵称）/ 标签展示 / 复制 / 删除 | ✅ 已有 | `src/service/library.js:75-148`；`src/store/characters.js:48-68`；`tests/m1.mjs` §5 |
| 三平台 + 通用卡站 URL 导入 | ✅ 已有 | `src/service/puller.js` + `src/core/universalImport.js`（M9/M12/M15）：Caveduck / Eden / DZMM 全功能抓卡 + Chub API / JanitorAI `__NEXT_DATA__`/OG / 直链 PNG·CHARX·JSON（遇到 Cloudflare/CAPTCHA 阻断如实透传，不绕过） |
| Persona 多套 / 默认 / 会话切换 | ✅ 已有 | `src/service/library.js:311-327`；`web/app.js:2262`（refreshPersonals）/`2327`（openPersonaDialog）；`tests/m9.mjs:453` |
| 世界 / 世界书关键词激活（常驻、次级键、预算） | ✅ 已有 | `src/core/lorebook.js:101-161`；`src/service/library.js:291-307`；`tests/m8.mjs:47` |
| 多开场白 | ✅ 已有 | `src/service/library.js:275`；`web/app.js:1382`；`tests/m8.mjs:341` |
| 流式 / 中止 / 半截入库 | ✅ 已有 | `src/service/chat.js:434`（send）；`src/server/app.js:775`（/messages）；`README.md:174` |
| 重生成 / 续写 | ✅ 已有 | `src/service/chat.js:461`（regenerate）/`501`（continueReply）；`src/server/app.js:781`/`790`；`tests/m6.mjs:80,168` |
| 编辑 / 删除单条消息 | ✅ 已有 | `src/server/app.js:697`（PATCH/DELETE 单条消息）；`tests/m6.mjs:212,232` |
| 平行分支 / 变体切换 | ✅ 已有 | `src/server/app.js:682`（/variant）；`web/app.js:584`（variant-pager）；`tests/m8.mjs:393` |
| 记忆摘要 / 锁定笔记 / 事实 / 角色状态 | ✅ 已有 | `src/core/memory.js:15-20`；`src/service/memory.js`；`tests/m4.mjs` |
| FTS5 中文检索 | ✅ 已有 | `src/store/search.js`；`tests/m0.mjs` §5 |
| 向量检索 / 语义召回（消息 + key_moment） | ✅ 已有 | `src/service/vector.js`、`src/store/embeddings.js`、`src/providers/embeddings.js`；设置面板「记忆与决策」；`tests/m11.mjs` §1–7/§9（44 PASS）；`npm test` 已串 |
| 决策模型 / 检索规划（System One） | ✅ 已有 | `src/service/decision.js`、`src/providers/decisions.js`；`src/service/chat.js`（planRetrieval）；设置面板可拉 `type=decision` 模型并测试；`tests/m11.mjs` §4–5 |
| 状态栏 widget（模板 / 字段白名单 / 校验 / 补抽） | ✅ 已有 | `src/core/state.js:322-332`；`src/core/sections.js`；`tests/m3.mjs` |
| 提示词检查器 / 预算分段 | ✅ 已有 | `src/server/app.js:755`（/prompt）；`web/app.js:966`（renderPromptReport）；`tests/m6.mjs:342` |
| 模型 / provider / 网关预设 / 自定义头 / 模型列表 | ✅ 已有 | `src/providers/*.js`；`src/service/settings.js`；`tests/m7.mjs` |
| 多会话 / 重命名 / 置顶 / 删除 | ✅ 已有 | `src/service/chat.js:133`（createChat）…`263`（remove）；`src/server/app.js:713`（chatMatch） |
| 写卡预设 / AI 向导 | ✅ 已有 | `src/core/presets.js:1-6`；`tests/m8.mjs:227` |
| 三旋钮（正反馈 / 防代演 / 上下文接力） | ✅ 已有 | `src/core/knobs.js:1-16,106-140`；`tests/m8.mjs:93` |
| 亮暗主题 / 响应式 / a11y / View Transitions | ✅ 已有 | `web/app.js:2754`（THEME_KEY）/`2757`（applyTheme）；`web/style.css:14-68`；`docs/12-ui2-report.md` |
| 宏替换（`{{char}}` / `{{user}}` / 变量） | ✅ 已有 | `src/core/macros.js`（M13）；`buildPrompt({macros})`；`tests/m13.mjs` §1/§3 |
| 卡级 `post_history_instructions` 进提示词 | ✅ 已有 | `src/core/prompt.js`（M13，拼在状态协议之后）；`tests/m13.mjs` §3 |
| 正则规则（作用域 / 时机 / 替换 / 裁剪） | ✅ 已有 | `src/core/regex.js`（M13/M14）：prompt/display/both + `user/char/reasoning/lorebook/all` 作用域 + `trimStrings` + ST `placement` 映射 |
| 群聊 | ✅ 已有 | `src/store/chats.js`（`chat_member` 表）+ `src/core/group.js` + `src/service/chat.js`（M15）：`natural`/`all`/`manual`/`smart` 4 模式、成员静音、`@点名`、`/turn` |
| TTS | ✅ 已有 | `src/service/tts.js` + `POST /api/tts/speak`（M15）：浏览器朗读 / OpenAI `/audio/speech` / 自定义 HTTP，含引号对白/代码块/标签过滤与 `/api/characters/:id/voice` 音色绑定 |
| 生图 | ✅ 已有 | `src/service/image.js` + `/imagine` + `POST /api/chats/:id/imagine`（M15）：OpenAI Images API 与本地 SVG 预览图，支持下载与同词重画 |
| 图片输入 / 多模态 | ✅ 已有 | `POST /api/uploads` + OpenAI `image_url` / Anthropic `image` / Gemini `inlineData`（M15），支持 `visionMode: auto|native|caption` |
| 消息翻译 | ✅ 已有 | `src/service/translate.js` + `POST /api/chats/:id/messages/:messageId/translate`（M15）：复用辅助模型或独立翻译配置 |
| 聊天记录导入导出 | ✅ 已有 | `src/service/chatIO.js`（M13/M14）：JSONL + `.txt` 导出、兼容 ST 字段、角色页「导入记录」与窗口拖入导入 |
| 预设包导入 / 按会话切换 | ✅ 已有 | `src/core/promptPresets.js` + `src/store/extras.js` + `/api/prompt-presets*`（M15）：导入 ST `prompts[]`/`prompt_order[]`，内置 `builtin-novel-direct` 并支持按会话切换 |
| 主题定制 / CSS / 导入导出 | ❌ 缺 | `web/app.js` 支持自动/亮/暗与思考过程开关；`web/style.css` 有意保留固定 OKLCH/单黄铜设计 token，不注入外部 CSS |
| 会话克隆 / 统计 / 全局会话筛选 | ✅ 已有 | `src/service/chat.js`（M14）+ `#/chats` `#view-chats` + `GET /api/chats?q=&characterId=&pinned=&isGroup=`（M15） |
| 快捷回复库 | ✅ 已有 | `quick_reply` 表 + `/api/quick-replies*` + `#quick-replies-bar` + `/命令`（M15） |
| 应用内备份 / 恢复 | ✅ 已有 | `src/service/backup.js`（M14/M15，schema v5）：支持界面一键打包 `.zip` 备份与在线原子恢复（含 v5 新表与立绘/可选设置） |
| 世界书条目向量化 | ✅ 已有 | `src/service/vector.js`（M14，schema v4）：非恒常世界书条目语义索引与召回 + `POST /api/vector/prune` 清理旧模型 |
| 工具调用 / MCP / 插件 / JS 沙箱 | ✅ 已有 | `src/service/tools.js` + `src/service/mcp.js`（HTTP/Stdio + 本地 `POST /mcp`）+ `src/service/plugins.js`（`node:vm` 沙箱与真实 `choice-deck-1.0.0.tpg` 兼容验证） |
| 表情图 / 立绘切换与多图回复 | ✅ 已有 | `src/core/expressions.js` + `src/core/mediaAssets.js` + `src/service/library.js`（M15/M16）：CHARX `expressions/` 与 `scenes/` 拆解、Caveduck `media.expressions` 语义描述与本地化、`[mood:...]` 角标与 `multiImageReply` 段落内嵌多图展示 |
| `tavern-home` 加固移植（加分项） | ✅ 已有 | `src/core/regex.js` ReDoS 护栏、`src/core/conditionExpr.js` 零 eval 求值器、`src/core/text.js` 流式 `<thinking>` 分流、`src/providers/openai.js` `[DONE]` 后尾包容错与截断标记、`src/core/retry.js` 瞬态退避重试 |

测试口径：`package.json` 已串联 `m0`–`m16` + `providers`，`npm test` 共 **507 项**（42 + 71 + 58 + 38 + 43 + 28 + 19 + 14 + 38 + 15 + 13 + 5 + 44 + 11 + 24 + 17 + 13 + 14），全绿。

## 4. 缺口矩阵

| 缺口 | Tavo 对应 | 实现成本 | 建议优先级 | 落点文件 |
|---|---|---|---|---|
| 宏替换（`{{char}}` / `{{user}}` / `{{persona}}` / 日期 / 变量） | [Macros](https://docs.tavoai.dev/en/guides/supported-macros/) | 中 | ✅ 已完成（M13） | `src/core/macros.js` + `src/core/prompt.js` + `tests/m13.mjs` |
| 卡级 `post_history_instructions` 进提示词 | [Character 字段](https://docs.tavoai.dev/en/guides/javascript-api/) | 低 | ✅ 已完成（M13） | `src/core/prompt.js` + `tests/m13.mjs` |
| 正则规则（作用域 / 时机 / 替换 / 裁剪） | [Regex](https://docs.tavoai.dev/en/guides/regular/) | 中 | ✅ 已完成（M13，prompt/display 两作用面） | `src/core/regex.js` + `src/service/settings.js` + `web/app.js` |
| 聊天记录导入导出（JSONL / TXT / JSON） | [Import & Export](https://docs.tavoai.dev/en/guides/chat/history/) | 低 | ✅ 已完成（M13，JSONL） | `src/service/chatIO.js` + `src/server/app.js` + `web/app.js` |
| 预设包导入 / 按会话切 main prompt 与 post-history | [Presets](https://docs.tavoai.dev/en/guides/preset/) | 中 | P1 | `src/core/presets.js` + `src/service/settings.js` + `web/app.js` |
| 群聊（4 种回复模式 / 静音 / 上下文选人） | [Group Chat](https://docs.tavoai.dev/en/guides/chat/group-chat/) | 高 | P1 | `src/store/chats.js`（成员表）+ `src/service/chat.js` + `src/server/app.js` + `web/app.js` |
| 通用角色卡 URL 导入（Chub / JanitorAI 等） | [Character Card URL Import](https://docs.tavoai.dev/en/guides/bots/) | 中 | P1 | `src/service/puller.js` + `src/core/cardio.js` |
| TTS（先 Web Speech，再接角色音色 / 自动播放） | [Voice](https://docs.tavoai.dev/en/guides/voice-connection/) | 中 | P1 | `src/service/tts.js`（新）+ `src/server/app.js` + `web/app.js` |
| 应用内备份 / 恢复 | [Backup](https://docs.tavoai.dev/en/guides/others/) | 低 | P1 | `src/server/app.js`（zip 导出/导入）+ `web/app.js` |
| 会话克隆 / 统计 / 全局会话列表与筛选 | [Chat Operations](https://docs.tavoai.dev/en/guides/chat/chat-actions/) | 低 | P1 | `src/service/chat.js` + `src/store/chats.js` + `web/app.js` |
| 快捷回复库 | [Custom Shortcuts](https://docs.tavoai.dev/en/guides/others/) | 低 | P2 | 新 `quick_replies` 表 + `web/app.js` |
| 生图（`/imagine` + 重生成 + 注入提示） | [Image Generation](https://docs.tavoai.dev/en/guides/voice-connection/image-setting/) | 中 | P2 | `src/service/image.js`（新）+ `src/server/app.js` + `web/app.js` |
| 图片输入 / 多模态 | [Image Sending](https://docs.tavoai.dev/en/guides/others/image-sent/) | 中 | P2 | `src/providers/openai.js` / `anthropic.js` / `gemini.js` + `web/app.js` |
| 主题定制 / CSS / 导入导出 | [Themes](https://docs.tavoai.dev/en/guides/theme/) | 中 | P2 | `web/style.css` + `src/store/themes.js`（新）+ `web/app.js` |
| 消息翻译 | [Translation](https://docs.tavoai.dev/en/guides/chat/translation/) | 低 | P2 | `src/service/translate.js`（新）+ `web/app.js` |
| 向量/决策设置 UI + 索引状态 + 世界书条目向量化 | [Vector](https://docs.tavoai.dev/en/guides/vector-memory/) | 中 | P2 | `web/app.js` + `web/index.html` + `src/core/lorebook.js` + `package.json:13` |
| 工具调用 / MCP / 插件 / JS 沙箱 | [Tool Calling](https://docs.tavoai.dev/en/guides/tool-calling/) | 高 | P2 | `src/providers/*.js` + `src/service/tools.js`（新）+ `web/app.js` |
| 思维链显示开关 | [FAQ](https://docs.tavoai.dev/en/qa/) | 低 | P2 | `web/app.js`（reasoning 块显示逻辑） |

**P0 共 4 条，P1 共 6 条，P2 共 8 条。**

## 5. 结论：要做到「常见酒馆该有的都有」还差什么

先给结论：本地平台不是「功能少」，而是**强在结构化卡编辑、状态栏校验、分层记忆、提示词检查器、分支状态回放、三平台拉卡**；短板集中在「ST 卡兼容层」和「周边生态」——这两块恰好是用户换平台时最先感知的。

形态差异单独说明：Tavo 是 Android / iOS 原生 App，本地是 `127.0.0.1` 的 Web；移动端靠响应式，不做原生壳，这一项不计入功能缺口。

### P0（不做就不算兼容常见酒馆）— **已全部落地（M13）**

1. **宏引擎**：`src/core/macros.js`，12 个宏；`buildPrompt({macros})` 对卡字段/世界/人设/记忆/召回/历史/输入统一替换。
2. **卡级 post-history 生效**：`data.post_history_instructions` 拼在状态协议之后、历史末尾（`src/core/prompt.js`）。
3. **正则管线**：`src/core/regex.js` + 设置面板「改写规则」，prompt/display 两作用面；卡自带 `regex_scripts` 一起套用。
4. **聊天记录导入导出**：`src/service/chatIO.js`，JSONL 导出（ST 可读）+ 导入（兼容 ST 字段）；`/api/chats/:id/export` / `/api/chats/import`。

### P1（常见酒馆的默认预期）— **M14 / M15 已全部落地**

1. ✅ **预设包**：导入 ST/社区 Preset，内置 `builtin-novel-direct`，按会话切换 main prompt、post-history、写作规则段（M15）。
2. ✅ **群聊**：多角色同场，支持 `natural` / `all` / `manual` / `smart` 四种模式、成员静音、`@点名` 与 `/turn`（M15）。
3. ✅ **通用 URL 导入**：Chub、JanitorAI 等卡站链接与直链 `.png`/`.charx`/`.json` 自动入库（M15）。
4. ✅ **TTS**：浏览器 Web Speech + OpenAI `/audio/speech` + 自定义 HTTP TTS，带角色音色绑定与对白过滤（M15）。
5. ✅ **应用内备份/恢复**：一键导出/导入 `.zip`（含 v5 全部新表、settings 与 assets）（M14 / M15）。
6. ✅ **会话管理增强**：会话克隆、统计、`#/chats` 全局会话列表与多维筛选（M14 / M15）。

### P2（有了更好，不影响基本盘）— **除外部 CSS 主题注入外已全部落地**

1. ✅ **快捷回复库**：`quick_reply` 表、输入框快捷栏 `#quick-replies-bar` 与 `/命令` 触发（M15）。
2. ✅ **生图**：`/imagine` 生成、同词重画、下载与助手附图注入（M15）。
3. ✅ **图片输入**：多模态原图直传（OpenAI / Anthropic / Gemini）与 `visionMode: auto|native|caption` 视觉转述（M15）。
4. ❌ **主题定制**：刻意保留 `web/style.css` 固定 OKLCH/单黄铜设计 token（支持自动/亮/暗三档），不注入外部 CSS/脚本。
5. ✅ **消息翻译**：独立翻译配置 / 辅助模型回退 + 对话消息内联「翻译 / 重译」（M15）。
6. ✅ **向量/决策补全**：设置/索引进度 UI + System One 决策模型（M11）+ 世界书条目向量化与旧模型清理（M14）。
7. ✅ **工具调用 / MCP / 插件**：三家模型统一工具调用循环 + 外部 HTTP/Stdio MCP + 本地 `POST /mcp` + `node:vm` `.tpg` 沙箱（M15）。
8. ✅ **思维链显示开关**：`/thinking` 与会话偏好一键显隐 reasoning，`creative/stream` 跨 chunk 分流（M14 / M15）。

## 6. 额外落地与待验证边界

| 项目 | 现状 | 处理 |
|---|---|---|
| 导演模式 / 节奏控制 | ✅ M15 已超前实现：`hold` / `balanced` / `push` 节拍规划（JSON + 启发式回退）与 `/director` 指令 | 已交付，关闭时保持 10 段基线 |
| 表情图 / 立绘表情差分 | ✅ M15 已超前实现：CHARX 自动拆解 `expressions/`、编辑器页签、`[mood:...]` 角标切换 | 已交付 |
| 内置社区 / 发现流 / 角色市场 | 未找到；角色来源是自建/导入，社区在 Discord 外部 | 待验证；本地 `docs/02-plan.md:314-320` 也明确不做卡市场 |
| 订阅 / 付费墙 | 商店页标免费、无广告；官方 Volink 一键配置给免费额度，用户评论提到额度限制；未发现订阅 | 待验证，不按「必须做订阅」立项 |
| 语音输入 | 仅当前版本（1.12.0）更新日志提到「Volink sync prefers system speech recognition」，没有独立功能文档 | 待验证 |
| Mac 原生客户端 | 本次只证实 Android + iOS；Mac 版未在官方商店页交叉证实 | 待验证 |

## 7. 主要来源

- Tavo 文档：<https://docs.tavoai.dev/en/>
- 角色与卡：<https://docs.tavoai.dev/en/guides/bots/>、<https://docs.tavoai.dev/en/guides/bots/create/>
- 聊天 / 群聊 / 记录：<https://docs.tavoai.dev/en/guides/chat/>、<https://docs.tavoai.dev/en/guides/chat/group-chat/>、<https://docs.tavoai.dev/en/guides/chat/history/>
- 世界书 / 记忆 / 正则 / 宏：<https://docs.tavoai.dev/en/guides/lore-book/>、<https://docs.tavoai.dev/en/guides/long-memory/>、<https://docs.tavoai.dev/en/guides/regular/>、<https://docs.tavoai.dev/en/guides/supported-macros/>
- 主题 / 语音 / 生图 / 翻译：<https://docs.tavoai.dev/en/guides/theme/>、<https://docs.tavoai.dev/en/guides/voice-connection/>、<https://docs.tavoai.dev/en/guides/voice-connection/image-setting/>、<https://docs.tavoai.dev/en/guides/chat/translation/>
- 工具 / 插件 / 向量：<https://docs.tavoai.dev/en/guides/tool-calling/>、<https://docs.tavoai.dev/en/guides/javascript-api/>、<https://docs.tavoai.dev/en/guides/vector-memory/>
- 商店与安装量：<https://play.google.com/store/apps/details?id=app.bitbear.tav>、<https://www.appbrain.com/app/tavo-ai-roleplay-frontend/app.bitbear.tav>
