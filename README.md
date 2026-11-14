# caveduck-platform

类 Caveduck 的本地 AI 角色扮演平台。**M0–M6 全部跑通**：数据层 / 卡系统 / 对话管线 / 状态栏 / 记忆压缩 / 12 段卡编辑器 / 重生成续写 / 三家 provider。

```
docs/01-research.md    调研：先例 / 原站功能面 / 技术点实测 / DZMM 方法论
docs/02-plan.md        实施计划：功能矩阵 / 选型 / 架构 / 提示词管线 / 里程碑
docs/03-m1-report.md   M1 报告：卡系统
docs/04-prior-art.md   2026-11 先例盘点：谁做过「更好的酒馆」、谁开源
docs/05-m2-report.md   M2 报告：提示词管线 / provider / SSE / 会话
docs/06-m3-report.md   M3 报告：状态栏三件套 / 校验 / 补抽 / 渲染
docs/07-usage.md       使用说明：怎么跑、怎么配模型、界面怎么用、怎么备份
docs/08-ui-pass.md     界面整备：design token / 主题 / 动效 / a11y 的证据与取舍
docs/09-m6-report.md   M6 打磨：重生成 / 续写 / 编辑历史 / 提示词全文
docs/10-m5-report.md   M5 报告：12 段结构 / 状态栏编辑 / 编辑器界面
web/tokens.json        设计 token 单源（颜色 OKLCH、间距、圆角、阴影、动效）
src/core/              crc32 / png / charx / card / cardio / tokens / prompt / state / memory —— 纯逻辑
src/providers/         openai（兼容）/ fake（本地假模型）/ index（注册表）
src/service/           library（卡库）/ chat（对话生命周期）/ settings（设置）/ memory（压缩）
src/store/             db(迁移) / characters / chats / messages / memories / search(FTS)
src/server/app.js      node:http 路由 + API + SSE + 静态文件
src/cli/import.js      命令行：导入 / 列表 / 详情 / 导出 / 删除
web/                   卡库 + 对话视图（原生 ES 模块，无构建）
tests/                 m0 42 · m1 71 · m2 51 · m3 38 · m4 43 · m5 28 · m6 19 · provider 14 项
```

## 跑起来

完整步骤见 **[docs/07-usage.md](docs/07-usage.md)**。最短路径：

```bash
npm run start:fake     # 不用 key，先把界面跑通 → http://127.0.0.1:8787
npm start              # 真模型（先在界面「模型」里填 Base URL / 模型 / key）
npm test               # 306 项验收
```

第一次用：右上角「模型」填 Base URL（如 `https://api.deepseek.com/v1`）、模型名、API key。
也可以直接给环境变量：

```bash
CAVEDUCK_API_KEY=sk-… CAVEDUCK_MODEL=deepseek-chat CAVEDUCK_BASE_URL=https://api.deepseek.com/v1 npm start
```

导入卡：

```bash
node src/cli/import.js 卡.png     # SillyTavern PNG（chara / ccv3 块）
node src/cli/import.js 卡.charx   # CHARX 卡包
node src/cli/import.js card.json  # 裸 JSON（v1 / v2 / v3 都吃）
```

或者把文件拖进网页。

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活 + 卡数 |
| GET | `/api/characters?q=` | 卡列表（摘要 / 会话数 / 头像） |
| POST | `/api/characters` | 新建空卡 |
| POST | `/api/characters/import?filename=x.png` | 原始字节导入（octet-stream） |
| GET/PATCH/DELETE | `/api/characters/:id` | 详情 / 改名改段落 / 删除 |
| POST | `/api/characters/:id/duplicate` | 复制 |
| GET | `/api/characters/:id/export?format=png\|charx\|json&spec=v3\|v2` | 导出 |
| GET/PUT | `/api/settings` | 模型设置（key 打码回显） |
| GET/POST | `/api/chats?characterId=` | 会话列表 / 新建 |
| GET/PATCH/DELETE | `/api/chats/:id` | 会话详情 / 改标题置顶 / 删除 |
| POST | `/api/chats/:id/messages` | **SSE**：`{content}` → user / prompt / delta / usage / state / message / error / done |
| POST | `/api/chats/:id/prompt?text=1` | 只组装不发送；带全文分段（检查器） |
| POST | `/api/chats/:id/regenerate` | SSE：重生成（可带 messageId 从某轮重来） |
| POST | `/api/chats/:id/continue` | SSE：续写最后一条助手消息 |
| PATCH/DELETE | `/api/chats/:id/messages/:mid` | 改正文 / 删一条消息 |
| GET/POST | `/api/chats/:id/memory` | 记忆面板：状态 / 新增 |
| PATCH/DELETE | `/api/chats/:id/memory/:mid` | 钉住 / 删除 |
| POST | `/api/chats/:id/compact` | 立即压缩 |

## 已拍板的结论（都有实测证据）

1. **数据层 `node:sqlite`**：Node 24.16 内置 SQLite 3.53，WAL 可用，零依赖。
2. **中文检索必须 unicode61 + 逐字切分**：FTS5 trigram 对中文两字词全漏。
3. **三种卡格式零依赖**：PNG（`ccv3`/`chara`）、CHARX（手写 zip）、JSON（v1/v2/v3 归一化到 v3）。
4. **提示词九段管线**：固定顺序、按优先级裁剪、历史从最老丢；一轮 12000 token 预算里
   迷雾山庄的卡本身占 1522，所以记忆必须靠摘要 + 检索，不能全塞。
5. **`post_history` 独立**：放历史末尾比放 system 中段遵从率高（83% vs 60%）。
6. **中断保留半截输出**：`meta.aborted=true`，宁可留半句不留空。
7. **记忆压缩靠「进度标记」而不是删消息**：`chat.compacted_through_id` 之前的消息已经进了摘要，
   消息本身永不删除（可回看、可 FTS 检索），只是不再进本轮提示词；压缩失败就不推进标记。

## 先例

`docs/04-prior-art.md` 有完整盘点。一句话：Luker（"Better SillyTavern"）最接近但**只发版不给源码**；
SillyTavern / RisuAI / Agnai 都卡在浏览器端数据模型；KokoroMemo 只做记忆层。
「卡库 + 分层记忆 + 状态栏协议」这一组能力，开源侧目前是空的。

## 状态栏（M3）

卡里的 `extensions.widget` 就是状态栏规格：

```
template      作者写的 HTML，模型碰不到
labels        txt_* 的文案，只有作者能改
state_vars    模型每轮只能填这些字段
```

每一轮：协议注入到 post-history → 模型在正文后吐 ```` ```state ```` 块 → 服务端剥离、校验
（字段白名单 / `txt_*` 保护 / AFF 0–100 且单轮 ±5 / TIME 不回退）、合并进 `chat.state_json`
→ 前端按模板渲染。漏写时自动非流式补抽一次。原文留在 `message.raw`，剥完的正文进 `body`。

## 记忆（M4）

聊到「最近 8 条之外、还没压缩的超过 24 条」时，后台把最老的一段交给模型压成 200–400 字摘要，
写进 `chat.summary` 并推进 `compacted_through_id`；摘要每轮都进提示词。
**锁定笔记 / 事实 / 角色状态**是结构化记忆，永不参与压缩，直接进提示词。
面板里可以立即压缩、手动加条目、钉住、删除。

## 卡编辑器（M5）

卡片详情里点「编辑」进入 `#/edit/<id>`：左侧 14 项导航（基础字段 + 12 段 + 状态栏），右侧表单，
顶部「未保存」提示。

- **12 段结构**：基本信息 / 外貌 / 过往 / 性格 / 说话方式 / 习惯与小动作 / 日常 / 世界观 /
  与玩家的关系 / 秘密（带触发条件）/ 写作要求 / 对外简介 —— 存进 `extensions.caveduck.sections`，
  导出 PNG / CHARX 时随卡带走，SillyTavern 会保留
- **进提示词**：按段拼进「角色」块（对外简介除外），空段跳过
- **状态栏**：模板 HTML、字段表、`txt_*` 文案、字段说明都能在界面里改，右侧实时预览；
  留空模板 = 关闭状态栏
## 模型接口

设置页的「接口」下拉里四选一，切换时自动填该家的默认 Base URL 与模型：

| 接口 | 默认 Base URL | 默认模型 | 说明 |
|---|---|---|---|
| OpenAI 兼容 | `https://api.deepseek.com/v1` | `deepseek-chat` | DeepSeek / OpenRouter / 本地 vLLM / llama.cpp |
| Anthropic | `https://api.anthropic.com/v1` | `claude-sonnet-4-5` | 原生 Messages API（system 走顶层字段） |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-pro` | 原生 streamGenerateContent |
| 假模型 | — | `fake-echo` | 不用 key，验证界面与流程 |

三家共用同一套事件契约（delta / reasoning / usage / done），业务层不认识具体厂商；
`tests/providers.mjs` 用假 fetch 回放三家的 SSE，不需要真 key。
## 界面

设计 token 在 `web/tokens.json`（颜色用 OKLCH + `light-dark()`，一套值服务亮/暗两主题），
`web/style.css` 只引用 token，不写死颜色。主强调色只有一个（黄铜），其余颜色只表达状态。

- 主题：顶栏「自动 / 亮 / 暗」，跟随系统或手动钉住，原生控件一起切
- 动效：视图切换用 View Transitions（卡缩略图 → 对话头像共享元素），气泡/抽屉/弹窗用
  `@starting-style` 进出，全部尊重 `prefers-reduced-motion`
- 排版：标题 `text-wrap: balance`、正文 `pretty`、数字等宽，行长上限 72ch
- a11y：skip-link、可见焦点环、`aria-live` 日志区、44px 触控目标、对比度实测见 `docs/08-ui-pass.md`

## 改与重来（M6）

聊到不满意的回复时，不用重开会话：

- **重生成**：删掉这条助手消息及其后的一切，用同一条用户输入重写（状态按剩余消息重放，不会残留已删那一轮的好感度）
- **从这重来**：在任意用户消息上重来，后面的对话全部作废
- **续写**：以最后一条回复当 prefill 让模型接着写，增量拼进同一条消息
- **编辑**：原地改正文（FTS 索引同步更新），改完可选「从这重来」
- **看全文**：提示词预算面板里点「看全文」，逐段原文 + 最终 messages 一次摊开

## 下一步

M5 卡编辑器（12 段表单 + 状态栏字段编辑）· 多 provider 原生接口（Anthropic / Gemini）·
群聊与表情图。详见 `HANDOFF.md`。
