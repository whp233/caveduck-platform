# 交接 · 2026-11-28（01:40 收口）

## 状态

M0 数据层 ✅ · M1 卡系统 ✅ · M2 对话管线 ✅ · M3 状态栏 ✅ · M4 记忆压缩 ✅ · M5 卡编辑器 ✅ · M6 打磨 ✅ · **M7 设置与网关 ✅** · **UI2 界面重做 ✅** · **三家云酒馆逆向调研收口 ✅**

版本 **0.7.0**。已追加实测补丁：`Library` 按 `dataDir` 自动隔离数据库（修好仅设 `CAVEDUCK_DATA` 会串写默认库的问题，`src/service/library.js:55-60`）、清理 `web/style.css` 重复 `.recent*` 与移动端隐藏 `#open-memory` 的旧账、补充三家最新抓包契约到 `research/`。

未做：**M8 卡归纳器与三平台适配**、会话级旋钮（`positive_bias` / `impersonation` / `context_relay`）、分级写卡 preset、分支对话、世界书条目编辑、多开场白管理、群聊 / 表情图 / 导演层 / TTS。

```
npm test            → 351 项全绿（42 + 71 + 58 + 38 + 43 + 28 + 19 + 14 + 38）
npm run start:fake  → http://127.0.0.1:8787（演示模式，无需 key）
npm start           → 真模型（左栏底部「模型」里填 Base URL / 模型 / key）
npm run shot -- --url http://127.0.0.1:8787/ --out docs/shots/x.png
```

远端：`https://github.com/whp233/caveduck-platform`（private，提交后 `git push` 即可）。
文档：使用说明 `docs/07-usage.md` · 界面取舍 `docs/08-ui-pass.md` · M7 `docs/11-m7-report.md` · 界面重做 `docs/12-ui2-report.md` · 红队报告 `docs/notes/m7-review.md`。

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
设计系统仍在 `web/style.css:14-68`（OKLCH + `light-dark()`、单一黄铜强调色、细线代替阴影、字号刻度、68ch 行长、`prefers-reduced-motion` 全分支）。
新截图 `docs/shots/ui2-*.png`；`tools/shot.mjs` 是零依赖无头 Edge 截图 + 控制台回归工具（`npm run shot`）。细节：`docs/12-ui2-report.md`。

## 现在能干什么

- 卡：导入（PNG / CHARX / JSON）、列表、详情、搜索、复制、删除、三种格式导出
- 会话：多会话、流式、可停止（半截入库）、首条话自动定标题、首页「接着上次」直达最近 4 个会话
- **改与重来**：重生成（整轮 / 从某条用户消息起）、续写（prefill 拼接）、原地编辑、删除、提示词全文检查器
- 状态栏：`extensions.widget` 三件套；校验、补抽、模板渲染、默认收起成一行摘要
- 记忆：滚动摘要 + 锁定笔记 / 事实 / 角色状态面板
- 模型：三家协议 + 9 个网关预设 + 自定义请求头 + 拉模型列表；设置值不会被环境变量或 `--fake` 悄悄压掉
- 界面：四视图、双主题、View Transitions、移动端抽屉、a11y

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

## 下一步（明天直接开干）

0. **M8 核心交付**（需求 1–3 主线，推荐最先动工）：
   - **卡归纳与平台导入器（`derive`）**：canonical 中间格式 + 适配器（Caveduck 公开 API JSON / Caveduck `chat/debug` 导出 / ST `.jsonl` / 纯文本聊天记录）+ LLM 结构化提取到 12 段 + 状态变量轨迹拟合 + 证据对照报告
   - **提示词系统与写作体验对齐**：增加会话级三旋钮（`positive_bias` / `impersonation` / `context_relay`）、DZMM 10 段写卡预设模板、编辑器从写卡向导一键生成或反推填充
1. **分支对话**：同一轮留多个版本对比（`message_variant` 表 + 左右切换），eden `/api/messages/versions` 已证明产品级可行。
2. **世界书条目编辑 / 多开场白管理**：补 UI 与导入时 12 段 ↔ v3 大字段双向映射（对齐 Eden `always|keyword` ≤30 词与 `lorebook-tail` 位置开关）。
3. **群聊 / 表情图 / TTS / 导演层**（P2）。
4. 顺手可清的小账（`style.css` 重复规则与手机端 `#open-memory` 隐藏已修复；`CAVEDUCK_DATA` 隔离库已修复）：
   - `web/tokens.json` 现在 0 引用，颜色源是 `style.css:14-68`（要么接回来，要么删掉）
   - `/api/models` 的超时写死 20s（`src/providers/models.js:31`），不可配
   - 会话级 `settings.provider` 只影响报告，流式用哪个模块仍由全局设置决定（`src/service/chat.js:83-87` vs `:374`）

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
- ✅ 界面整备（design token / 双主题 / 动效 / a11y）
- ✅ 设置优先级修正 + 自定义请求头 + 拉模型列表 + 网关预设
- ✅ 零依赖无头截图工具 `tools/shot.mjs` 与界面截图
