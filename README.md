# caveduck-platform

类 Caveduck / EdenChat / DZMM 的本地 AI 角色扮演平台。**M0–M16 全部跑通**：数据层（Migration v5）/ 卡系统 / 9–10 段动态提示词管线 / 状态栏 / 分层与向量记忆 / 14 项卡编辑器（含表情差分、情境多图 CG 库与音色）/ 群聊 4 模式、导演层与故事助推器 / ST 预设包与快捷回复 / 多模态附图、`/imagine` 生图、多图情境回复、Caveduck 动态封面与富媒体本地化、内联翻译、独立 TTS / 通用 URL 导入 / 工具调用 + MCP（Client & Server）+ `.tpg` VM 插件沙箱。
当前版本 **0.16.0**。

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
docs/13-tavo-parity.md  Tavo 功能对标：31 条已证实能力 + 缺口矩阵（P0/P1/P2）
docs/14-m11-m13-report.md M11–M13 报告：向量/决策真机数据 / Caveduck 抓卡 / P0 补齐
docs/notes/m7-review.md 红队审查：3 个致命 + 8 个严重 + 7 个存疑，带探针脚本输出
docs/shots/ui2-*.png    界面截图（亮暗 × 首页/角色页/对话/设置/编辑器/记忆/提示词/移动端）
src/core/               crc32 / png / charx / card / cardio / tokens / prompt / state / memory / vector / macros / regex / conditionExpr / text / retry / promptPresets / director / group / expressions / mediaAssets / universalImport
src/providers/          openai / anthropic / gemini / fake / embeddings / decisions / auth / models / gateways
src/service/            library / chat / settings / memory / derive / puller / platformAuth / vector / decision / logImport / chatIO / backup / director / image / translate / tts / tools / mcp / plugins
src/store/              db(迁移v5) / characters / chats / messages / memories / search(FTS) / embeddings / extras
src/server/app.js       node:http 路由 + API + SSE + 本地 /mcp + 静态文件
src/cli/import.js       命令行：导入 / 在线拉取(--pull) / 提卡(--derive) / 列表 / 导出 / 删除
tools/shot.mjs          零依赖无头截图 + 控制台回归（npm run shot）
web/                    五视图界面（含 #/chats 全局会话筛选 / 群聊栏 / 扩展中心弹窗 / 动态视频封面与内嵌多图渲染）
tests/                  m0 42 · m1 71 · m2 58 · m3 38 · m4 43 · m5 28 · m6 19 · providers 14 · m7 38 · m8 15 · m9 13 · m10 5 · m11 44 · m12 11 · m13 24 · m14 17 · m15 13 · m16 14 = 507
```

## 跑起来

完整步骤见 **[docs/07-usage.md](docs/07-usage.md)**。最短路径：

```bash
npm run start:fake     # 不用 key，先把界面跑通 → http://127.0.0.1:8787（占用时自动顺延 8788+）
npm start              # 真模型（先在界面「模型」里填 Base URL / 模型 / key；支持 --port 8788）
npm test               # 507 项验收（M0–M16）
```

第一次用：点左下角 **「模型」**（手机上是右上角齿轮）填 Base URL（如 `https://api.deepseek.com/v1`）、模型名、API key。保存即生效，存在 `data/settings.json`。

也可以给环境变量（**只填空缺，不覆盖你在界面上存过的值**）：

```bash
CAVEDUCK_API_KEY=sk-… CAVEDUCK_MODEL=deepseek-chat CAVEDUCK_BASE_URL=https://api.deepseek.com/v1 npm start
```

导入卡 / 从三平台拉取或聊天记录提卡：

```bash
node src/cli/import.js 卡.png     # SillyTavern PNG（chara / ccv3 块）
node src/cli/import.js 卡.charx   # CHARX 卡包
node src/cli/import.js card.json  # 裸 JSON（v1 / v2 / v3 都吃）
node src/cli/import.js --pull https://caveduck.io/zh-hans/characters/<uuid>
node src/cli/import.js --pull https://www.eden-chat.com/works/<uuid>
node src/cli/import.js --pull https://www.dzmm.ai/chat/<chatId> --token <jwt> [--prefill]
node src/cli/import.js --derive session.json --save
```

或者把文件拖进网页。

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活 + 卡数 |
| GET | `/api/characters?q=` | 卡列表（摘要 / 会话数 / 头像） |
| POST | `/api/characters` | 新建空卡 |
| POST | `/api/characters/import?filename=x.png` | 原始字节导入（octet-stream） |
| POST | `/api/characters/pull` | 三平台在线只读拉取（`createChat: true` 入库直聊 · `withLogs: true` 连 Caveduck 历史一起搬 · 有 Cookie 时角色链接自动升级 debug） |
| GET/PUT | `/api/platform-auth` | 本机三平台 Cookie/Token 凭据绑定状态（打码回显，存 `.gitignore` 文件） |
| POST | `/api/platform/recent` | 拉取当前绑定账号在 Caveduck / EdenChat 的最近会话列表（Caveduck 0 基分页） |
| POST | `/api/platform/search` | Caveduck 站内搜卡 `{q, page, pageSize}` |
| POST | `/api/platform/browse` | Caveduck 热门 / 新品 `{view: 'popular'\|'recent'}` |
| POST | `/api/platform/chatlogs` | 预览某会话的 chatlogs 轮数与最新状态（不落库） |
| GET | `/api/vector/status?chatId=` | 向量索引进度 + 旧模型过期条数 + 决策模型配置（只读，不联网） |
| POST | `/api/vector/reindex` | 重建某会话消息、记忆与关联世界书向量索引 `{chatId, force, limit}` |
| POST | `/api/vector/prune` | 清理非当前模型的旧向量索引 `{chatId?}` |
| GET | `/api/backup?secrets=0\|1` | 导出完整备份 `.zip`（SQLite 快照 + `assets/` + 可选设置与凭据） |
| POST | `/api/backup/restore` | 在线原子恢复完整备份 `.zip`（`octet-stream`） |
| POST | `/api/embeddings/test` | 用草稿值打一发 embedding，返回维度与样本余弦 |
| POST | `/api/decision/test` | 用草稿值打一发 System One 三题探针 |
| GET | `/api/chats/:id/export?format=jsonl\|txt` | 导出 JSONL（ST 可读）或纯文本 `.txt` |
| GET | `/api/chats/:id/stats` | 会话统计（消息数 / 双方字数 / 陪伴天数 / 记忆条数） |
| POST | `/api/chats/:id/clone` | 克隆会话（支持 `upToMessageId` 从半路分叉） |
| POST | `/api/chats/import` | 导入 JSONL 到新会话 `{characterId, title, data}` |
| POST | `/api/characters/derive`、`/wizard` | 从导出 JSON / `.jsonl` / DZMM / 文本归纳提卡，或 AI 一句话向导建卡 |
| GET/PATCH/DELETE | `/api/characters/:id` | 详情 / 改名改段落 / 绑定 `worldId` / 删除 |
| GET | `/api/characters/:id/editor` | 编辑器数据（基础字段 + 12 段 + 世界书 + 多开场白 + 状态栏定义） |
| PATCH | `/api/characters/:id/sections`、`/fields`、`/book`、`/greetings`、`/widget` | 12 段 / 基础字段 / 世界书 / 多开场白 / 状态栏模板分别保存 |
| GET/POST/PATCH/DELETE | `/api/worlds`、`/api/worlds/:id` | 共享世界观与世界书词条管理 |
| GET/POST/PATCH/DELETE | `/api/personals`、`/api/personals/:id` | 玩家人设（Persona）管理与默认人设设定 |
| POST | `/api/characters/:id/duplicate` | 复制 |
| GET | `/api/characters/:id/export?format=png\|charx\|json&spec=v3\|v2` | 导出 |
| GET/PUT | `/api/settings` | 模型设置（key 打码回显，带 `sources` / `notes` / `gateways` / `demoMode`） |
| GET/POST | `/api/models` | 拉网关的模型列表；`POST` 可带未保存的草稿 `provider/baseUrl/apiKey/headers` |
| GET/POST | `/api/chats?characterId=&q=&pinned=&isGroup=` | 会话列表与筛选 / 新建（支持单聊、群聊 `memberIds`、`greetingIndex`、`personalId`） |
| GET/PATCH/DELETE | `/api/chats/:id` | 会话详情 / 改标题置顶、切 `groupMode` / 切换 `personalId` 与偏好 / 删除 |
| PATCH | `/api/chats/:id/settings` | 偏好旋钮（正反馈 / 防代演 / 接力 / `storyBooster` / `multiImageReply`）/ `lorebookPosition` / `promptPresetId` / 导演层 / 工具开关 |
| POST/PATCH/DELETE | `/api/chats/:id/members`、`/members/:characterId` | 群聊成员拉入、静音切换、移出（至少保留 1 人） |
| POST | `/api/chats/:id/turn` | **SSE**：群聊 `/turn` 让下一位（或指定成员）不新增玩家消息直接接话 |
| POST | `/api/chats/:id/imagine`、`/api/images/generate` | 对话内 `/imagine` 插画生成并可选注入助手附图 |
| POST | `/api/chats/:id/messages/:mid/translate` | 消息内联翻译（复用辅助模型或独立 `translateModel`） |
| POST | `/api/uploads` | 上传图片（多模态 `image_url`/`image`/`inlineData`）与文本附件 |
| POST | `/api/tts/speak` | 独立 TTS 语音合成（OpenAI / 自定义 HTTP / 模拟流） |
| GET/POST/PATCH/DELETE | `/api/prompt-presets*`、`/api/quick-replies*` | ST Preset 导入（`prompts[]`/`prompt_order[]`）与预设切换、快捷回复库 |
| GET/POST/PUT/DELETE | `/api/tools`、`/api/variables`、`/api/mcp/servers*`、`POST /mcp` | 内置工具、会话/全局变量、外部 MCP Server（HTTP/Stdio）与本地 MCP 服务 |
| GET/POST/PATCH/DELETE | `/api/plugins*` | `.tpg` 压缩包或纯 JS 钩子插件导入、试运行（`node:vm` 沙箱）、启用与卸载 |
| GET/POST/DELETE | `/api/characters/:id/expressions`、`/scene-media`、`/voice` | 表情差分立绘、情境多图 CG 库与角色独立音色绑定 |
| POST/PATCH | `/api/chats/:id/messages/:mid/variant` | 生成平行分支变体 / 切换当前选中分支 |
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

设计系统在 `web/style.css` 顶部 token 区（旧文档提到的 `web/tokens.json` 目前没有任何文件引用，颜色以 CSS 为准）：

- **颜色**：四套主题（微光烟熏 / 暖纸阅读 / 极简炭黑 / 深夜书房），语义 token 不变，只换调色板；暖纸是米白纸面 + 朱红，其余三套是不同温度的烟熏玻璃
- **层次**：细线 + 纸面，阴影只给浮层；字号是一张刻度表（display / xl / lg / body / sm / xs / micro），正文 16.5px / 1.92 行高，行长 680px
- **主题**：左栏底部主题按钮循环四套，写 localStorage；`?theme=paper|charcoal|warm|dynamic` 只影响本次渲染（给截图脚本用），旧的 `light/dark/auto` 自动映射
- **动效**：视图切换用 View Transitions（卡封面 → 对话头像共享元素），全部有 `prefers-reduced-motion` 分支
- **交互细节**：消息操作悬浮在气泡上方不占高度；推理模型的 `reasoning` 流式展开成「思考过程 · N 字」；设置面板五页签、页头页脚固定只滚中间；≤900px 左栏变抽屉 + 遮罩
- **a11y**：skip-link、可见焦点环、消息区 `role="log" aria-live="polite"`、原生 `<dialog>`、图标按钮都有 `aria-label`

截图与回归用零依赖工具：`npm run shot -- --url http://127.0.0.1:8787/ --out docs/shots/x.png --viewport 1440x900 [--dark] [--full] [--click "#open-settings"]`，stdout 一行 JSON，含 `consoleErrors` / `pageErrors`。

## 改与重来（M6）

聊到不满意的回复时，不用重开会话：

- **重生成**：删掉这条助手消息及其后的一切，用同一条用户输入重写（状态按剩余消息重放，不会残留已删那一轮的好感度）
- **从这重来**：在任意用户消息上重来，后面的对话全部作废
- **续写**：以最后一条回复当 prefill 让模型接着写，增量拼进同一条消息
- **编辑**：原地改正文（FTS 索引同步更新），改完可选「从这重来」
- **看全文**：提示词预算面板里点「看全文」，逐段原文 + 最终 messages 一次摊开

## 向量记忆与决策模型（M11）

两条独立于聊天模型的可选链路，都不配也能正常聊：

| 能力 | 协议 / 端点 | 行为 |
|---|---|---|
| 向量记忆 | OpenAI 兼容 `POST /embeddings`；`baseUrl` 空时复用聊天 base | 消息与 `key_moment` 增量建索引（按模型分区、正文指纹失效）；语义召回与 FTS 用 RRF 融合 |
| 决策模型 | System One `POST {base}/systemone`（`/openai/v1` 自动推导 `/systemone/v1`） | 每轮判三题：`need_memory` / `ooc` / `intent`；失败或超时退回启发式，不阻塞对话 |

- **索引是增量且可中断的**：每轮后台补 96 条，导入 189 条旧会话不会在第一条消息上卡 30 秒；设置页有「重建当前会话索引」。
- **召回不会被历史挤掉**：`retrieval` 优先级 82 > `history` 80，且每条命中截断到 300 字（`src/core/prompt.js`、`src/service/chat.js`）。
- **真机数据**（2026-11-28，OpenCode Go）：`qwen3-embedding-8b` 4096 维，80 条消息 11.9–18.4s；`gemini-decision-1` 单次 791ms，need_memory 0.90 / ooc 0.01 / intent act 0.99。
- **决策模型的 output 是 `decision`**：用 `/chat/completions` 会得到 400 `ModelProtocolUnsupported`（已实测）；所以单独走 System One，模型列表里 `type=decision` 的项也单独筛。

## Caveduck 快速抓卡（M12）

- **站内搜卡 / 热门**：拉卡台顶部直接搜，点结果自动填链接并预览，不用回网页复制。
- **链接自动升级**：已绑定 Cookie 时，贴 `characters/<uuid>` 会先查 `last-chat-session`，拿到会话就走 `chat/debug`（含秘辛与 Lore）；失败静默回退公开卡。
- **一键搬历史**：拉个人会话时勾「连历史对话一起搬」，分页抓 `chatlogs`（0 基、最多 200 页），逐轮写 `state_patch`、最新状态写 `chat.state`、长期记忆写 `chat.summary`，压缩进度停在最近 12 条。
- **最近会话**：页码改 0 基，多语言 `{en, "zh-hans"}` 取值，不再出现 `[object Object]`。

## 宏 / 正则 / 聊天记录（M13）

对齐 Tavo / SillyTavern 的四个 P0（`docs/13-tavo-parity.md`）：

- **宏**：`{{char}}` `{{user}}` `{{description}}` `{{personality}}` `{{scenario}}` `{{persona}}` `{{input}}` `{{lastMessage}}` `{{time}}` `{{date}}` `{{weekday}}` `{{isotime}}`，以及 M15 新增 `{{group}}` `{{getvar::}}` `{{getglobalvar::}}` `{{random::}}` `{{roll::}}` `{{#if ...}}...{{/if}}`（`src/core/macros.js`、`src/core/conditionExpr.js`）。
- **卡级 `post_history_instructions`**：拼在状态协议之后、历史末尾（`src/core/prompt.js`）。
- **正则改写**：设置面板一行一条 `查找 => 替换`，prompt 侧生效；卡自带 `extensions.regex_scripts` 一起套用；内置 ReDoS 回溯启发式拦截危险规则（`src/core/regex.js`）。
- **聊天记录**：`GET /api/chats/:id/export` 导出 JSONL（同时写 `mes` 与 `body`，SillyTavern 直接能读）；`POST /api/chats/import` 回灌，兼容 ST 的 `is_user`/`mes`/`send_date`。对话页右上角「导出」直接下载。

## 群聊 / 扩展中心 / 多模态与沙箱（M15）

- **预设包与快捷回复**：导入 SillyTavern `.json` Preset，内置「默认·小说直写」，可在会话「偏好」按聊切换；扩展中心管理快捷回复，`#quick-replies-bar` 与 `/命令` 触发。
- **群聊、导演层与故事助推器**：左栏「建群聊」创建 2+ 人群聊，对话顶部展示 `#group-bar`（`natural`/`all`/`manual`/`smart` 4 模式、静音开关、「下位接话」`POST /turn`）；偏好里支持一键 **故事助推器（`storyBooster`）** 或 `/booster` 零延迟防止卡顿停滞，也可开启 **导演层** 生成结构化节拍（`hold`/`balanced`/`push`）。
- **多模态 / 表情差分 / 多图情境回复 / 生图 / 翻译 / TTS**：输入框「附图」/粘贴图片直传三家多模态模型；支持 Caveduck 动态封面与富媒体本地化（`src/core/mediaAssets.js`）、CHARX 表情差分与 `scenes/` 拆解；在会话偏好开启 **「包含多张图像的回复（`multiImageReply`）」** 后，助手回复可在多个段落下方内嵌渲染多张情境图或循环 MP4；支持 `/imagine` 生图、消息「翻译」与角色绑定音色朗读。
- **通用 URL 导入 / 工具 / MCP / `.tpg` 沙箱**：`puller` 支持 Chub / JanitorAI / 直链 PNG·CHARX·JSON（遇到 Cloudflare/CAPTCHA 直接透传阻断），内置工具 + MCP + `node:vm` 沙箱运行 Tavo `.tpg` 插件（如 `choice-deck`）。

## 已完成与规划

M0–M15 全部交付项与 Tavo 功能对标表见 `docs/13-tavo-parity.md`；交接明细与测试账本见 `HANDOFF.md`。
