# 使用说明

> 面向「打开就能用」。全部本地跑，数据在自己硬盘上，不需要账号。
> 环境：Windows + Node ≥ 24（本机 v24.16 已验证）。版本 0.14.0。

---

## 1. 三分钟跑起来

```powershell
cd C:\Users\whp18\dev\caveduck-platform

# 想先看界面 / 没有 API key：
npm run start:fake

# 要真模型（先准备好 key，见第 2 节）：
npm start
```

打开 **http://127.0.0.1:8787** 。

> `start:fake` 是**演示模式**：只有「这台机器上还没存过 provider」时才用内置假模型。
> 假模型会假装流式输出、也会吐状态块，用来验证界面和整条链路；内容是一段固定说明，不会真的扮演角色。
> 你在界面上保存过 provider 之后，`--fake` 就不再影响它。

端口被占就换一个：

```powershell
$env:PORT=9000; npm start
```

---

## 2. 配模型（只做一次）

点 **左下角「模型」**（手机上是右上角齿轮）：

| 字段 | DeepSeek（推荐） | 本地 Ollama | OpenRouter |
|---|---|---|---|
| Base URL | `https://api.deepseek.com/v1` | `http://127.0.0.1:11434/v1` | `https://openrouter.ai/api/v1` |
| 模型 | `deepseek-chat` | `qwen2.5:14b` 之类 | `deepseek/deepseek-chat` |
| API Key | `sk-…` | 随便填（如 `ollama`） | `sk-or-…` |

省事的做法：面板最上面一排是**网关预设**（DeepSeek / OpenCode Go / OpenCode Zen / OpenRouter / Anthropic / Gemini / Ollama / LM Studio / 假模型），点一下把协议、地址、模型、请求头一起填好，你只需要补 key。

**不知道模型名**：点模型框旁边的「拉取列表」，服务端会去问网关现在有哪些模型，拿到的塞进下拉候选；失败原因直接显示在框下面（地址错、key 错、缺请求头都会说清楚）。

其余四项先用默认：温度 1.0、单轮上限 900、上下文预算 12000、历史条数 24。
保存后立刻生效，存在 `data/settings.json`（不进 git）。

### 需要额外请求头的网关

OpenCode Go 这类网关缺一个头就直接 400，界面上看不出原因。在「自定义请求头」里一行一个：

```
x-opencode-session: caveduck-local
```

规则：名字会自动转小写；值只接受 ASCII（写中文会存不进去，会提示）；`host` / `content-length` / `connection` / `transfer-encoding` 这几个不允许自定义；最多 40 个。写了 `Authorization: Bearer …` 时，上面的 API Key 可以留空。

面板里还有 3 个一键按钮：OpenCode Go / OpenRouter 统计头 / Anthropic 版本。

### 字段旁边的小字：值是从哪来的

| 标记 | 含义 |
|---|---|
| （没有） | 来自 `settings.json`，正常 |
| `默认` | 用的内置默认值 |
| `演示` | `--fake` 给的值，你还没选过 |
| `<环境变量名> 覆盖` | 环境变量在生效（红字，通常是遗留的 `CAVEDUCK_*`） |

### 也可以不用界面，给环境变量

优先级是 **默认值 < 演示模式 < 设置文件 < 环境变量（只填空缺）**：

```powershell
$env:CAVEDUCK_API_KEY = "sk-…"
$env:CAVEDUCK_MODEL   = "deepseek-chat"
$env:CAVEDUCK_BASE_URL = "https://api.deepseek.com/v1"
npm start
```

- **你在界面上存过的值赢过环境变量**。想强行用环境变量压过文件：`$env:CAVEDUCK_ENV_FORCE = "1"`（返回的 `notes` 里会写明哪一项被覆盖）。
- 支持：`CAVEDUCK_API_KEY` / `DEEPSEEK_API_KEY`、`CAVEDUCK_BASE_URL`、`CAVEDUCK_MODEL`、`CAVEDUCK_PROVIDER`、`CAVEDUCK_HEADERS`（JSON）。

> `deepseek-reasoner` 会先吐推理内容，界面里显示成可折叠的「思考过程 · N 字」，正文照常流式。

---

## 3. 卡怎么进来

三种都行，不用挑：

- **拖进网页**（最省事）：把 PNG 角色卡 / `.charx` / `card.json` 拖到窗口任意位置
- **点「导入角色卡」**（左栏底部）：多选也行
- **命令行**：

```powershell
node src/cli/import.js "C:\path\卡.png"
node src/cli/import.js --list
node src/cli/import.js --show 迷雾山庄
node src/cli/import.js --export 迷雾山庄 --format charx --out .\
```

导入后卡存在 `data/platform.db`，立绘剥掉卡数据后存 `data/assets/<id>.png`。

---

## 4. 界面怎么用

四个视图，地址栏的 `#` 会跟着变，浏览器后退键能直接用：

```
卡库（#/）
 ├─ 「接着上次」：最近聊过的 4 个会话，点一下直接回去
 ├─ 书架：点封面 → 角色页
 └─ 搜索框按名字 / 昵称过滤

角色页（#/c/<id>）
 ├─ 立绘 / 标签 / 简介 / 字数与会话数
 ├─ 开始对话、编辑角色卡
 ├─ 导出 PNG / CHARX / JSON、复制、删除
 ├─ 会话列表（旧会话都在这）
 └─ 档案：12 段里填了哪几段

对话页（#/chat/<id>）
 ├─ 顶部：角色名、消息数、记忆 / 新会话 / 模型
 ├─ 状态栏：卡带 widget 时按作者模板渲染，默认收成一行摘要
 ├─ 消息区：流式输出；鼠标移到消息上，上方浮出操作（重生成 / 从这重来 / 编辑 / 删除）
 ├─ 思考过程：推理模型先想几秒，展开成可折叠的一段
 └─ 底部：提示词预算（比例条 + 每段 token + 丢了什么）、「看全文」、输入框

卡编辑器（#/edit/<id>）
 └─ 左栏 14 项（基础字段 + 12 段 + 状态栏），右栏表单，顶部「未保存」
```

**键盘**：Enter 发送，Shift+Enter 换行，Esc 关弹层（设置 / 记忆 / 看全文）。
窄屏（≤900px）左栏收成抽屉，点遮罩或 × 收起；对话页和编辑器自带页头，不再叠全局条。

### 状态栏是什么

带 widget 的卡（比如迷雾山庄）会在每轮结束后给出一个 ```` ```state ```` 块，
界面顶部那块「时间 / 备忘录 / 好感度」就是它渲染的。服务端会校验：

- 好感度只能 0–100，单轮最多 ±5
- 时间只能前进（换天除外）
- 作者写的文案（`txt_*`）模型改不了
- 非法字段直接丢，不会写坏界面

模型漏写状态块时，会自动补抽一次（非流式，最多 400 token）。

### 记忆是什么

聊够 24 条没压缩的消息，后台自动把最老的一段压成 200–400 字摘要，之后每一轮都带着摘要。
最近 8 条永远保留原文。**「锁定笔记」永不参与压缩** —— 想让它一直记住的事（称呼、边界、约定）
写在这里。

面板里也能手动：立即压缩 / 加一条 / 钉住 / 删除。消息本身永远不删，能回看也能检索。
（手机窄屏下对话页头部的「记忆」按钮会隐藏，改从角色页或放宽窗口进入。）

---

## 5. 数据在哪，怎么备份

```
data/platform.db      ← 卡、会话、消息、记忆、状态（单个 SQLite 文件）
data/assets/*.png     ← 剥掉卡数据的立绘
data/settings.json    ← 模型配置（含 key，别提交；只写你改过的字段）
```

备份方式有两种：
- **界面一键备份**（推荐）：左下角「模型」→ 最底部「完整备份与恢复」→ 点「导出备份 (.zip)」（可选是否包含本机 API Key 与平台 Cookie），导出 `caveduck-backup-*.zip`；换机或回滚直接点「从备份恢复…」选中 zip 即可在线原子恢复，不用停服务。
- **手动备份**：停服务后直接复制整个 `data/` 目录。

想重置：停服务，删 `data/platform.db*`，重开即可。

---

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| **填了 key，回话的还是本地假模型** | 看设置面板字段旁的标记：写着「演示」说明文件里没存过 provider（存一次就好）；红字「`CAVEDUCK_*` 覆盖」说明有残留环境变量在生效，关掉那个环境变量或设 `CAVEDUCK_ENV_FORCE` 前先确认 |
| 发消息提示「缺少 API key」 | 没配模型；填 key，或用 `npm run start:fake`；也可以在自定义请求头里写 `Authorization` |
| 「拉取列表」报「换了地址又没带 key」 | 这是保护：换了 BASE URL 又没填 key 时，不会把已存的 key 发到新地址。在面板里填一次 key 再拉 |
| 「拉取列表」报「返回的不是 JSON」 | 地址填错（少了 `/v1` 或填到了网页首页），或者这层需要额外请求头 |
| 请求 403「只接受 127.0.0.1 / localhost 访问」 | 用 `127.0.0.1` 或 `localhost` 打开；别用局域网 IP / 自定义域名（挡 DNS rebinding） |
| 请求 415「请求体必须是 application/json」 | 手工调接口时漏了 `content-type: application/json` |
| `EADDRINUSE` / 端口占用 | 换端口：`$env:PORT=9000; npm start`；或先关掉占用 8787 的 node |
| 导入 PNG 报「没有可读的角色卡」 | 这张 PNG 没嵌 `chara` / `ccv3` 块（可能是普通图片或导出时丢了数据） |
| 状态栏不动 | 卡里没有 `extensions.widget`；或模型一直漏写（看「本轮提示词预算」里 post_history 是否为 0 token） |
| 回复被截断 | 单轮上限（默认 4096，最大 131072）到了；在「模型」里调大 `maxTokens`，或让它分段写 |
| 界面 404 / 空白 | 服务没起或起在别的端口；确认控制台打印的地址；`?theme=dark` 只影响主题，不影响路由 |
| 向量记忆不生效 | 设置里勾了「启用向量记忆」但没填模型/地址；点「测一下向量接口」看是 401、404 还是维度不对 |
| 决策模型 400 `ModelProtocolUnsupported` | decision 模型不能走 `/chat/completions`；把协议切到 System One，或改用「聊天模型判 JSON」 |
| 召回块被预算丢掉 | 提示词检查器里看 `retrieval` 段；M11 起它优先级 82 > history 80，若仍被丢说明卡本身太大，调小 `historyLimit` 或加大 `budget` |

---

## 7. M11–M14 新功能怎么用

### 向量记忆（可选）

1. 左下角「模型」→ 拉到底部「记忆与决策」。
2. 勾「启用向量记忆」，点「拉取列表」→ 选 `qwen3-embedding-8b`（或任意 embedding 模型）。
   网关如果给了 `api.embeddings.base_url`，地址会自动填好。
3. 点「测一下向量接口」：返回维度 + 三个样本的余弦，说明通不通。
4. 打开任意会话，点「重建当前会话索引」（消息 + 记忆 + 角色/世界书条目会一起建索引）；换模型后可点「清理旧模型索引」释放过期行。之后每轮会自动补 96 条，不阻塞对话。

不配也能聊：检索退回 FTS，行为和以前一致。

### 决策模型（可选）

- **System One**（OpenCode Go）：勾「启用决策模型」，模型选 `gemini-decision-1`，地址留空会自动推导
  `.../inference/go/systemone/v1`。
- **任意网关**：协议选「聊天模型判 JSON」，模型填你常用的聊天模型（DeepSeek / GLM 都行），
  每轮多一次很小的 JSON 判定。
- 判三件事：要不要回忆旧剧情、是不是场外指令、意图。失败/超时自动退回启发式。

### 缓存优化与辅助模型

- **双区段 KV-Cache 管线**：在「模型」设置或会话「偏好」里开启后，稳定设定与历史留在前缀，动态世界书/召回移到历史尾部，Anthropic 协议同步注入 `ephemeral` 缓存断点（续写 prefill 自动保底）。
- **辅助小模型**：可单独指定 `auxModel`（及可选独立协议/地址/Key）负责摘要压缩与状态栏补抽，省主模型费用。

### 正则改写（支持四作用域）

设置面板「改写规则」一行一条（支持 `[作用面|作用域/标志]` 前缀）：

```
\*([^*]+)\* => 「$1」
[display|char] 嗯嗯 => 嗯
[prompt|user/i] ooc => 
```

作用面支持 `prompt / display / both`，作用域支持 `user / char / reasoning / lorebook / all`。卡里自带的 `extensions.regex_scripts` 会合并去重一起套用。

### 聊天记录导出 / 导入 / 克隆

- **导出**：对话页右上角「导出」下载 `.jsonl`（SillyTavern 可读）；「偏好」弹窗里可「导出纯文本 (.txt)」。
- **导入**：角色页「会话」面板点「导入记录」选 `.jsonl` 文件，或直接把 `.jsonl` 拖进当前角色/对话窗口。
- **克隆与统计**：「偏好」弹窗显示会话统计（消息数 / 字数 / 陪伴天数），支持一键「克隆此会话」。
- **朗读与思考开关**：助手消息悬停栏支持浏览器原生「朗读」；「偏好」弹窗或输入 `/thinking` 可一键隐藏/显示思考过程。

### Caveduck 一键抓卡

「三平台拉卡」页顶部搜索框 → 点结果自动填链接 → 勾「连历史对话一起搬」→「入库并立即开聊」。
已绑定 Cookie 时，贴普通角色链接也会自动升级到 `chat/debug`（含秘辛与 Lore）。

---

## 8. 现在还没做的

- 群聊、表情图差分、导演层、预设包导入（ST Preset）、快捷回复库
- 图片输入（多模态）与对话内生图、消息翻译、工具调用 / MCP / JS 插件沙箱
- 虚拟滚动（几百条有分页加载，上千条单屏展开才可能偏重）

路线见 `docs/02-plan.md`，当前进度见 `HANDOFF.md`，Tavo 对标见 `docs/13-tavo-parity.md`，
这一轮的技术细节见 `docs/14-m11-m13-report.md`。
