# caveduck-platform

类 Caveduck 的本地 AI 角色扮演平台。**M0–M7 全部跑通**：数据层 / 卡系统 / 对话管线 / 状态栏 / 记忆压缩 / 12 段卡编辑器 / 重生成续写 / 三家 provider / 设置优先级与网关配置。
当前版本 **0.7.0**。

```
docs/01-research.md     调研：先例 / 原站功能面 / 技术点实测 / DZMM 方法论
docs/02-plan.md         实施计划：功能矩阵 / 选型 / 架构 / 提示词管线 / 里程碑
docs/03-m1-report.md    M1 报告：卡系统
docs/04-prior-art.md    2026-11 先例盘点：谁做过「更好的酒馆」、谁开源
docs/05-m2-report.md    M2 报告：提示词管线 / provider / SSE / 会话
docs/06-m3-report.md    M3 报告：状态栏三件套 / 校验 / 补抽 / 渲染
docs/07-usage.md        使用说明：怎么跑、怎么配模型、界面怎么用、怎么备份
docs/08-ui-pass.md      界面整备：design token / 主题 / 动效 / a11y 的证据与取舍
docs/09-m6-report.md    M6 打磨：重生成 / 续写 / 编辑历史 / 提示词全文
docs/10-m5-report.md    M5 报告：12 段结构 / 状态栏编辑 / 编辑器界面
docs/11-m7-report.md    M7 报告：设置优先级反了 / 自定义请求头 / 拉模型列表
docs/12-ui2-report.md   界面重做：四视图 + 左栏索引 / 设计系统 / 截图矩阵
docs/notes/m7-review.md 红队审查：3 个致命 + 8 个严重 + 7 个存疑，带探针脚本输出
docs/shots/ui2-*.png    界面截图（亮暗 × 首页/角色页/对话/设置/编辑器/记忆/提示词/移动端）
src/core/               crc32 / png / charx / card / cardio / tokens / prompt / state / memory —— 纯逻辑
src/providers/          openai / anthropic / gemini / fake / auth（请求头）/ models（拉列表）/ gateways（预设）
src/service/            library（卡库）/ chat（对话生命周期）/ settings（设置）/ memory（压缩）
src/store/              db(迁移) / characters / chats / messages / memories / search(FTS)
src/server/app.js       node:http 路由 + API + SSE + 静态文件
src/cli/import.js       命令行：导入 / 列表 / 详情 / 导出 / 删除
tools/shot.mjs          零依赖无头截图 + 控制台回归（npm run shot）
web/                    四视图界面（原生 ES 模块，无构建：index.html / style.css / app.js）
tests/                  m0 42 · m1 71 · m2 58 · m3 38 · m4 43 · m5 28 · m6 19 · providers 14 · m7 38 = 351
```

## 跑起来

完整步骤见 **[docs/07-usage.md](docs/07-usage.md)**。最短路径：

```bash
npm run start:fake     # 不用 key，先把界面跑通 → http://127.0.0.1:8787
npm start              # 真模型（先在界面「模型」里填 Base URL / 模型 / key）
npm test               # 351 项验收
```

第一次用：点左下角 **「模型」**（手机上是右上角齿轮）填 Base URL（如 `https://api.deepseek.com/v1`）、模型名、API key。保存即生效，存在 `data/settings.json`。

也可以给环境变量（**只填空缺，不覆盖你在界面上存过的值**）：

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
| GET | `/api/characters/:id/editor` | 编辑器数据（基础字段 + 12 段 + 状态栏定义） |
| PATCH | `/api/characters/:id/sections`、`/fields`、`/widget` | 12 段 / 基础字段 / 状态栏模板分别保存 |
| POST | `/api/characters/:id/duplicate` | 复制 |
| GET | `/api/characters/:id/export?format=png\|charx\|json&spec=v3\|v2` | 导出 |
| GET/PUT | `/api/settings` | 模型设置（key 打码回显，带 `sources` / `notes` / `gateways` / `demoMode`） |
| GET/POST | `/api/models` | 拉网关的模型列表；`POST` 可带未保存的草稿 `provider/baseUrl/apiKey/headers` |
| GET/POST | `/api/chats?characterId=` | 会话列表 / 新建 |
| GET/PATCH/DELETE | `/api/chats/:id` | 会话详情 / 改标题置顶 / 删除 |
| POST | `/api/chats/:id/messages` | **SSE**：`{content}` → user / prompt / reasoning / delta / usage / state / message / error / done |
| POST | `/api/chats/:id/prompt?text=1` | 只组装不发送；带全文分段（检查器） |
| POST | `/api/chats/:id/regenerate` | SSE：重生成（可带 messageId 从某轮重来） |
| POST | `/api/chats/:id/continue` | SSE：续写最后一条助手消息 |
| PATCH/DELETE | `/api/chats/:id/messages/:mid` | 改正文 / 删一条消息 |
| GET/POST | `/api/chats/:id/memories` | 记忆面板：状态 / 新增 |
| PATCH/DELETE | `/api/memories/:id` | 钉住 / 删除 |
| POST | `/api/chats/:id/compact` | 立即压缩 |

安全边界（本机单用户，不做登录，但校验来源）：`Host` 不是 `127.0.0.1` / `localhost` / `[::1]` → 403（`src/server/app.js:133-137, 174-179`）；带 body 的请求必须是 `application/json` → 否则 415（`app.js:85-101`）。

## 模型设置

### 优先级（这条曾经反了）

```
默认值  <  演示模式（--fake）  <  设置文件  <  环境变量（只填空缺）
```

- **你在界面上存的值永远赢过环境变量**。只有 `CAVEDUCK_ENV_FORCE=1` 才让环境变量强行压过文件，且会在返回的 `notes` 里写明。
- 环境变量认这几个：`CAVEDUCK_API_KEY` / `DEEPSEEK_API_KEY`、`CAVEDUCK_BASE_URL`、`CAVEDUCK_MODEL`、`CAVEDUCK_PROVIDER`、`CAVEDUCK_HEADERS`（JSON）。
- 实现：`src/service/settings.js:164-194`（读 + 演示层）、`:196-221`（存，稀疏落盘）、`:259-286`（环境变量补空缺）。启动横幅会打印「现在到底在跟谁说话」（`src/server.js:26-36`）。

### 网关预设

设置面板顶部一排 chips，点一下把协议 / Base URL / 模型 / 请求头一起填好（数据在 `src/providers/gateways.js`，界面在 `web/app.js:1323-1332`）：

| 预设 | 协议 | Base URL | 备注 |
|---|---|---|---|
| DeepSeek 官方 | openai | `https://api.deepseek.com/v1` | 直连，无额外头 |
| OpenCode Go（Zen 订阅） | openai | `https://opencode.ai/zen/go/v1` | **必须带 `x-opencode-session`**，否则 400 `MissingSessionID` |
| OpenCode Zen | openai | `https://opencode.ai/zen/v1` | 通用端点 |
| OpenRouter | openai | `https://openrouter.ai/api/v1` | `x-title` 只做统计 |
| Anthropic 官方 | anthropic | `https://api.anthropic.com/v1` | 原生 Messages API |
| Google Gemini | gemini | `https://generativelanguage.googleapis.com/v1beta` | key 只走 `x-goog-api-key` 头 |
| 本地 Ollama / LM Studio | openai | `http://127.0.0.1:11434/v1` / `:1234/v1` | 不需要 key |
| 内置假模型 | fake | — | 不联网，验证界面 |

### 拉取模型列表

模型框旁边「拉取列表」→ `POST /api/models`（`src/server/app.js:306-351`）。三家接口形状不同，`src/providers/models.js` 统一成 `{items:[{id,label,contextLength}], total, url}`：OpenAI 兼容读 `data`/`models`、Anthropic 补 `?limit=1000`、Gemini 过滤掉不支持 `generateContent` 的项。按 id 排序去重，20 秒超时。

**草稿值语义**（保存前就能试）：

| 你做了什么 | 会用哪份凭据 | 落盘 |
|---|---|---|
| 直接点拉取 | 已存的 key 与请求头 | 不 |
| 换了 BASE URL，没填 key | 不带已存 key，直接 400「换了地址又没带 key」 | 不，且请求不发出去 |
| 换了地址并在面板里填了 key | 只用这次填的 key | 不 |

响应里的 `usedStoredKey` / `withheldStoredKey` / `auth` 三个字段说明本次用了谁的凭据。

### 自定义请求头

「一行一个 `Key: Value`」，也可以写 `#` 开头的注释行。规则（`src/service/settings.js:74-105`）：

- 名字统一小写；只认 RFC 9110 token 字符
- 值只接受可见 ASCII（中文/全角会让 `fetch` 直接抛 `ByteString` 错，所以在保存时就拦）
- 空值丢弃；**`host` / `content-length` / `connection` / `transfer-encoding` / `upgrade` / `expect` 不允许自定义**
- 单值 ≤ 2048 字符，最多 40 个

合并顺序（`src/providers/auth.js:32-47`）：默认头 → 若自定义头里已经带了鉴权就不补 key → 自定义头最后合并（可以覆盖 `content-type`）。所以在请求头里写 `Authorization: Bearer …` 时，上面的 API Key 可以留空。

界面里还有 3 个请求头预设按钮：OpenCode Go / OpenRouter 统计头 / Anthropic 版本。

### 字段旁的来源标记

每个字段名后面会标出「这个值是从哪来的」（`web/app.js:1231-1245`）：

| 标记 | 含义 |
|---|---|
| （无） | 来自 `settings.json`，正常的 |
| `默认` | 谁都没给，用的是内置默认值 |
| `演示` | `--fake` 给的默认值，你还没选过 |
| `<环境变量名> 覆盖` | 环境变量在生效（红字） |

`--fake` 只是**演示默认值**：只有「这台机器上没存过 provider」时才会用假模型。你一旦保存过 provider，`--fake` 就不再影响它 —— 这条是 M7 修的 bug（`docs/11-m7-report.md`）。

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
8. **设置文件赢过环境变量**：默认 < 演示 < 文件 < 环境变量只填空缺；`CAVEDUCK_ENV_FORCE=1` 才强制。
9. **自定义头归用户、运行时头归运行时**：跳数/长度/连接这类头不让用户碰，其余最后合并。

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

角色页点「编辑角色卡」进入 `#/edit/<id>`：左侧 14 项导航（基础字段 + 12 段 + 状态栏），右侧表单，
顶部「未保存」提示，保存后按钮变灰。

- **12 段结构**：基本信息 / 外貌 / 过往 / 性格 / 说话方式 / 习惯与小动作 / 日常 / 世界观 /
  与玩家的关系 / 秘密（带触发条件）/ 写作要求 / 对外简介 —— 存进 `extensions.caveduck.sections`，
  导出 PNG / CHARX 时随卡带走，SillyTavern 会保留
- **进提示词**：按段拼进「角色」块（对外简介除外），空段跳过
- **状态栏**：模板 HTML、字段表、`txt_*` 文案、字段说明都能在界面里改，右侧实时预览；
  留空模板 = 关闭状态栏

## 界面

四个视图 + 左栏索引，没有详情抽屉（截图见 `docs/shots/ui2-*.png`，细节见 `docs/12-ui2-report.md`）：

| 视图 | 路由 | 干什么 |
|---|---|---|
| 卡库（书架） | `#/` | 搜索、导入、**接着上次**（最近 4 个会话直达） |
| 角色页 | `#/c/:id` | 立绘 / 标签 / 简介 / 导出复制删除、会话列表、档案 |
| 对话 | `#/chat/:id` | 流式消息、状态栏、提示词预算条 + 看全文、记忆 |
| 卡编辑器 | `#/edit/<id>` | 14 项分区表单 |

设计系统在 `web/style.css:14-68` 的 `:root`（旧文档提到的 `web/tokens.json` 目前没有任何文件引用，颜色以 CSS 为准）：

- **颜色**：一套值走 `light-dark(亮, 暗)`，跟着 `<html style="color-scheme">` 走；亮色是纸、暗色是墨，**唯一强调色是黄铜**
- **层次**：细线 + 纸面，阴影只给浮层；字号是一张刻度表（display / xl / lg / body / sm / xs / micro），行长 68ch
- **主题**：左栏底部「自动 / 亮 / 暗」，跟随系统或手动钉住，原生控件一起切；`?theme=dark` 只影响本次渲染（给截图脚本用）
- **动效**：视图切换用 View Transitions（卡封面 → 对话头像共享元素），全部有 `prefers-reduced-motion` 分支
- **交互细节**：消息操作悬浮在气泡上方不占高度；推理模型的 `reasoning` 流式展开成「思考过程 · N 字」；设置面板页头页脚固定、只滚中间；≤900px 左栏变抽屉 + 遮罩
- **a11y**：skip-link、可见焦点环、消息区 `role="log" aria-live="polite"`、原生 `<dialog>`、图标按钮都有 `aria-label`

截图与回归用零依赖工具：`npm run shot -- --url http://127.0.0.1:8787/ --out docs/shots/x.png --viewport 1440x900 [--dark] [--full] [--click "#open-settings"]`，stdout 一行 JSON，含 `consoleErrors` / `pageErrors`。

## 改与重来（M6）

聊到不满意的回复时，不用重开会话：

- **重生成**：删掉这条助手消息及其后的一切，用同一条用户输入重写（状态按剩余消息重放，不会残留已删那一轮的好感度）
- **从这重来**：在任意用户消息上重来，后面的对话全部作废
- **续写**：以最后一条回复当 prefill 让模型接着写，增量拼进同一条消息
- **编辑**：原地改正文（FTS 索引同步更新），改完可选「从这重来」
- **看全文**：提示词预算面板里点「看全文」，逐段原文 + 最终 messages 一次摊开

## 下一步

分支对话 · 世界书条目编辑 · 多开场白管理 · 群聊 / 表情图 / TTS。详见 `HANDOFF.md`。
