# 使用说明

> 面向「打开就能用」。全部本地跑，数据在自己硬盘上，不需要账号。
> 环境：Windows + Node ≥ 24（本机 v24.16 已验证）。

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

> `start:fake` 用的是内置假模型：它会假装流式输出、也会吐状态块，用来验证界面和整条链路。
> 内容是一段固定说明，不会真的扮演角色。

端口被占就换一个：

```powershell
$env:PORT=9000; npm start
```

---

## 2. 配模型（只做一次）

点右上角 **「模型」**：

| 字段 | DeepSeek（推荐） | 本地 Ollama | OpenRouter |
|---|---|---|---|
| Base URL | `https://api.deepseek.com/v1` | `http://127.0.0.1:11434/v1` | `https://openrouter.ai/api/v1` |
| 模型 | `deepseek-chat` | `qwen2.5:14b` 之类 | `deepseek/deepseek-chat` |
| API Key | `sk-…` | 随便填（如 `ollama`） | `sk-or-…` |

其余四项先用默认：温度 1.0、单轮上限 900、上下文预算 12000、历史条数 24。
保存后立刻生效，存在 `data/settings.json`（不进 git）。

**也可以不用界面**，给环境变量（优先级高于文件）：

```powershell
$env:CAVEDUCK_API_KEY = "sk-…"
$env:CAVEDUCK_MODEL   = "deepseek-chat"
$env:CAVEDUCK_BASE_URL = "https://api.deepseek.com/v1"
npm start
```

> 想省钱又想看效果：DeepSeek 的 `deepseek-chat` 最便宜；`deepseek-reasoner` 会额外吐推理内容
> （界面里归到 reasoning 事件，目前只透传不显示）。

---

## 3. 卡怎么进来

三种都行，不用挑：

- **拖进网页**（最省事）：把 PNG 角色卡 / `.charx` / `card.json` 拖到窗口任意位置
- **点「导入卡」**：多选也行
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

```
卡库（首页）
 ├─ 点卡 → 右侧抽屉：字数、标签、世界书条数、校验提示
 │    ├─ 开始对话 → 新建会话
 │    ├─ 会话列表 → 回到旧会话
 │    └─ 导出 PNG / CHARX / JSON、复制、删除
 └─ 搜索框按名字 / 昵称过滤

对话页
 ├─ 顶部：角色名、消息数、记忆 / 新会话 / 模型
 ├─ 状态栏：如果卡带 widget，这里会按作者模板渲染（时间、好感度、备忘录…）
 ├─ 消息区：流式输出；生成中「发送」变「停止」
 ├─ 记忆：摘要、未压缩条数、立即压缩、锁定笔记 / 事实的增删
 └─ 底部：本轮提示词预算（每段 token、丢了什么、历史保留几条）
```

**键盘**：Enter 发送，Shift+Enter 换行，Esc 关抽屉 / 弹窗。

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

---

## 5. 数据在哪，怎么备份

```
data/platform.db      ← 卡、会话、消息、记忆、状态（单个 SQLite 文件）
data/assets/*.png     ← 剥掉卡数据的立绘
data/settings.json    ← 模型配置（含 key，别提交）
```

备份 = 复制 `data/` 整个目录（停服务再拷最稳）。换机器搬过去就能接着用。

想重置：停服务，删 `data/platform.db*`，重开即可。

---

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 发消息提示「缺少 API key」 | 没配模型；点「模型」填 key，或用 `npm run start:fake` |
| `EADDRINUSE` / 端口占用 | 换端口：`$env:PORT=9000; npm start`；或先关掉占用 8787 的 node |
| 导入 PNG 报「没有可读的角色卡」 | 这张 PNG 没嵌 `chara` / `ccv3` 块（可能是普通图片或导出时丢了数据） |
| 状态栏不动 | 卡里没有 `extensions.widget`；或模型一直漏写（看「本轮提示词预算」里 post_history 是否为 0 token） |
| 回复被截断 | 单轮上限 900 token 到了；调大 `maxTokens`，或让它分段写 |
| 界面 404 / 空白 | 服务没起或起在别的端口；确认控制台打印的地址 |

---

## 7. 现在还没做的

- 卡编辑器（12 段表单）—— 现在只能导入和改 JSON 段落
- reroll / 续写 / 改历史后重生成
- 世界设定实体的界面入口（表和导入都支持，UI 没做）
- 多 provider 原生接口（Anthropic / Gemini），目前只有 OpenAI 兼容
- 群聊、表情图、TTS

路线见 `docs/02-plan.md`，当前进度见 `HANDOFF.md`。
