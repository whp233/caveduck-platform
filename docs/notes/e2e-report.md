# 黑盒端到端验收报告（e2e · 设置优先级 / 请求头 / 模型列表 / 安全 / 界面矩阵）

- 被测仓库：`C:\Users\whp18\dev\caveduck-platform`（HEAD `8729d24`；开工时工作区已有一处外部改动，收尾时的完整 `git status` 见 §7）
- 执行时间：2026-11-15 13:35–14:05（Asia/Shanghai）
- 执行方式：**只跑不改**。脚本全部放在 `%TEMP%\caveduck-e2e-e2e2\`，收尾已删除；仓库里只新增本文件与 `docs/shots/e2e-*.png`
- 环境下限：Node `v24.16.0`、PowerShell `7.7.0`、Edge `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`

## 0. 结论速览

| # | 检查项 | 结论 |
|---|--------|------|
| 1 | 设置优先级（演示 < 文件 < 环境变量只填空缺） | **通过**（含 `CAVEDUCK_ENV_FORCE=1` 反向验证） |
| 2 | 自定义请求头真的发到上游 + `Authorization: Bearer` | **通过**（假网关逐字段核对 `req.headers`） |
| 3 | `POST`/`GET /api/models` 排序与「换地址不带已存 key」 | **通过**（跨源 400 且假网关 B 计数器 0） |
| 4 | 安全：Host 白名单 403、`text/plain` 写请求 415 | **通过** |
| 5 | 界面矩阵 12 张（亮/暗 × 5 视图 + 2 张 390×844） | **通过**（13 张全部 `consoleErrors=[]`、`pageErrors=[]`、均 > 20KB） |
| 6 | 对话页 `#prompt-inspect` 弹层出现「分段」 | **通过**（截图 + DOM 文本双证） |

API 断言 29 条全过（`api-checks.mjs` 退出码 0，`failed: 0`）。**未发现致命问题**，因此没有触发 `send_message → lead`。

一个**必须先说**的坑（任务书本身有陷阱，见 §2）：**`CAVEDUCK_DATA` 不隔离数据库**。按任务书字面「独立 `CAVEDUCK_DATA` 临时目录」起实例，SQLite 仍指向仓库的 `data/platform.db`，后续建角色/发消息会写进真实库。我用 `CAVEDUCK_DB` 补齐隔离后才继续。

## 1. 隔离与现场保护

8787 的既有实例（PID 10452，真实 DeepSeek 配置）全程只被 **GET**，未杀、未改其 `data/`。所有写操作都发生在临时实例上。

临时实例的实际启动环境（两条路径都要给，缺一条就会写到真实库）：

```powershell
$env:CAVEDUCK_DATA = 'C:\Temp\caveduck-e2e-e2e2\data-a'          # 卡库 + settings.json
$env:CAVEDUCK_DB   = 'C:\Temp\caveduck-e2e-e2e2\data-a\platform.db'  # SQLite（关键）
$env:PORT          = '8799'
Start-Process 'C:\Program Files\nodejs\node.exe' -ArgumentList 'src/server.js','--fake' `
  -WorkingDirectory 'C:\Users\whp18\dev\caveduck-platform' `
  -RedirectStandardOutput 'C:\Temp\caveduck-e2e-e2e2\logs\a.out' `
  -RedirectStandardError  'C:\Temp\caveduck-e2e-e2e2\logs\a.err'
```

启动日志确认隔离生效：

```
caveduck-platform · http://127.0.0.1:8799
模型:   内置假模型（不联网） · 没有 key
数据库: C:\Temp\caveduck-e2e-e2e2\data-a\platform.db
卡库:   C:\Temp\caveduck-e2e-e2e2\data-a
已有卡: 0 张
```

## 2. 发现：`CAVEDUCK_DATA` 不足以隔离（任务书陷阱）

**现象**：第一次按任务书只设 `CAVEDUCK_DATA` 起 `--fake` 实例，启动日志打出

```
数据库: C:\Users\whp18\dev\caveduck-platform\data\platform.db   ← 指向真实库
卡库:   C:\Temp\caveduck-e2e-e2e2\data-a
已有卡: 1 张                                                    ← 读到了真实卡
```

**原因**（代码事实）：`src/server.js:21` 只把 `CAVEDUCK_DATA` 传给 `openLibrary({ dataDir })`，而数据库路径是另一条线 —— `src/store/db.js:13`：

```js
export const DEFAULT_DB_PATH = process.env.CAVEDUCK_DB
  || path.join(import.meta.dirname, '..', '..', 'data', 'platform.db');
```

`settings.json` 跟着 `dataDir` 走（`src/service/settings.js:155`），所以只有「设置」被隔离了，**会话/角色/消息全在真实库里**。

**处置**：发现后立刻停掉该实例（只做过 `GET /api/health`、`GET /api/settings` 等只读调用，未写入），改用 `CAVEDUCK_DATA` + `CAVEDUCK_DB` 双环境变量重启。真实库未被写：

| 文件 | 验收结束时 mtime | 说明 |
|------|------------------|------|
| `data/platform.db` | 2026-11-14 20:27:17 | 与开工前一致（未变） |
| `data/settings.json` | 2026-11-15 07:42:00 | 未变 |
| `data/platform.db-wal` | 2026-11-15 07:42:10 | 未变 |

**建议**（不改代码，只记录）：`src/server.js` 的启动日志已经把数据库路径打出来了，这就是发现它的入口；如果希望「一条环境变量换全部数据目录」，应在 `openLibrary` 里按 `dataDir` 推导默认 DB 路径（`CAVEDUCK_DB` 仍优先），否则任何「用 `CAVEDUCK_DATA` 做隔离」的脚本/CI 都会静默污染真实库。

## 3. 逐项验收

### 3.1 设置优先级（检查项 1）

命令（P1 = 临时实例，端口 8799；假网关分别是 8798 / 8797）：

```powershell
# 演示态
Invoke-WebRequest 'http://127.0.0.1:8799/api/settings' -UseBasicParsing
# 显式存 openai（地址故意指向死端口，避免意外联网）
Invoke-WebRequest 'http://127.0.0.1:8799/api/settings' -Method Put -ContentType 'application/json' `
  -Body '{"provider":"openai","baseUrl":"http://127.0.0.1:1/v1","model":"e2e-model-temp"}' -UseBasicParsing
# 重启同一数据目录（不带 --fake）后再读
```

| 检查项 | 期望 | 实际 | 结论 |
|--------|------|------|------|
| `--fake` 首次 `GET /api/settings` | `provider=fake`、`sources.provider=demo`、notes 非空 | `provider=fake`、`model=fake-echo`、`demoMode=true`、`sources.provider=demo`、`sources.model=demo`、notes=`演示模式（--fake）：这台机器上没存过 provider，先用内置假模型跑界面。` | 通过 |
| `PUT` 显式 provider=openai 后回读 | `provider=openai`、`sources.provider=file` | `provider=openai`、`sources.provider=file`（`baseUrl`/`model` 也是 `file`），`notes=[]` | 通过 |
| 重启**不带** `--fake` 后回读 | 仍是 openai（演示模式没焊进文件） | `provider=openai`、`baseUrl=http://127.0.0.1:1/v1`、`model=e2e-model-temp`、`sources.provider=file`、`demoMode=false` | 通过 |
| 重启后的启动日志 | 打 openai，不是假模型 | `模型:   openai · e2e-model-temp · http://127.0.0.1:1/v1 · 没有 key` | 通过 |

**临时 `settings.json` 原文**（PUT 之后、重启之前，`C:\Temp\caveduck-e2e-e2e2\data-a\settings.json`）：

```json
{
  "provider": "openai",
  "baseUrl": "http://127.0.0.1:1/v1",
  "model": "e2e-model-temp"
}
```

稀疏落盘生效：文件里**没有** `fake`、没有 `fake-echo`、没有满屏默认值。后续 api 检查再 PUT 一次（带 key 与请求头），文件变成：

```json
{
  "provider": "openai",
  "baseUrl": "http://127.0.0.1:8798/v1",
  "model": "e2e-model",
  "apiKey": "sk-e2e-test-key",
  "headers": {
    "x-opencode-session": "e2e"
  }
}
```

**补充：环境变量只填空缺 / `CAVEDUCK_ENV_FORCE=1`**（这条直接对应本轮修的线上级 bug）：

| 场景 | 启动环境 | 期望 | 实际 | 结论 |
|------|----------|------|------|------|
| 文件里已是 openai，环境变量给 fake | `CAVEDUCK_PROVIDER=fake` | 文件赢 → openai | `provider=openai`、`sources.provider=file`、启动日志 `模型:   openai · e2e-model · http://127.0.0.1:8798/v1 · 有 key` | 通过 |
| 同上 + 强制开关 | `CAVEDUCK_PROVIDER=fake` + `CAVEDUCK_ENV_FORCE=1` | 环境变量赢 → fake，且给出提示 | `provider=fake`、`sources.provider=env:CAVEDUCK_PROVIDER`、notes=`provider 被 CAVEDUCK_PROVIDER 强制覆盖（CAVEDUCK_ENV_FORCE=1）。` | 通过 |
| 强制覆盖后文件是否被写坏 | — | 文件仍 openai | `settings.json` 仍是 openai/8798/sk-…/headers，环境变量没落盘 | 通过 |

### 3.2 自定义请求头真的发出去（检查项 2）

假网关 A（`node gateway.mjs --port 8798 --log … --name A`）逐条记录 `req.headers` 原文；`PUT /api/settings` 写入 `headers: {"x-opencode-session":"e2e"}`、`apiKey: sk-e2e-test-key`、`baseUrl: http://127.0.0.1:8798/v1` 后 `POST /api/chats/<id>/messages`。

**假网关记到的会话请求 `req.headers`（原文，未加工）**：

```json
{
  "host": "127.0.0.1:8798",
  "connection": "keep-alive",
  "content-type": "application/json",
  "accept": "text/event-stream",
  "authorization": "Bearer sk-e2e-test-key",
  "x-opencode-session": "e2e",
  "accept-language": "*",
  "sec-fetch-mode": "cors",
  "user-agent": "node",
  "accept-encoding": "gzip, deflate",
  "content-length": "1021"
}
```

拉模型列表那次请求的头（同一套规则）：

```json
{
  "host": "127.0.0.1:8798",
  "connection": "keep-alive",
  "accept": "application/json",
  "authorization": "Bearer sk-e2e-test-key",
  "x-opencode-session": "e2e",
  "accept-language": "*",
  "sec-fetch-mode": "cors",
  "user-agent": "node",
  "accept-encoding": "gzip, deflate"
}
```

请求体（假网关记录，截断 500 字）确认真的走了配置的模型：`{"model":"e2e-model","messages":[{"role":"system","content":"你在一场持续的互动叙事里扮演场景中的人物…"},{"role":"user","content":"你好，这是一条 e2e 测试消息。"}],"temperature":1,"stream":true,"stream_options":{"include_usage":true},"max_tokens":900}`

SSE 回包（客户端侧观察）：`status=200`、`content-type: text/event-stream; charset=utf-8`，事件序列 `["user","prompt","delta","delta","delta","usage","message","done"]`，正文拼接 = `这是假网关的流式回复。`，无 `error` 事件；随后 `GET /api/chats/<id>` 回读出 `[{"role":"user",…},{"role":"assistant","body":"这是假网关的流式回复。"}]`。

| 检查项 | 期望 | 实际 | 结论 |
|--------|------|------|------|
| 上游收到 `x-opencode-session: e2e` | 有 | `"x-opencode-session": "e2e"` | 通过 |
| 上游收到 `Authorization: Bearer` | 有 | `"authorization": "Bearer sk-e2e-test-key"` | 通过 |
| 上游 `content-type` 未被自定义头破坏 | `application/json` | `application/json` | 通过 |
| SSE 全链路（假网关 → 浏览器 → 落库） | delta 拼接正确、落库 2 条 | 见上 | 通过 |

### 3.3 拉模型列表（检查项 3）

假网关 `/v1/models` **故意返回乱序** `[{id:"m2"},{id:"m1"}]`，用来看服务端有没有排序。

| 检查项 | 命令 | 期望 | 实际 | 结论 |
|--------|------|------|------|------|
| `POST /api/models`（不带 baseUrl，用已存地址） | `curl -X POST /api/models -d '{"provider":"openai"}'` | 200，items 排序 `m1,m2`，走已存 key | 200；`ids=["m1","m2"]`、`total=2`、`url=http://127.0.0.1:8798/v1/models`、`usedStoredKey=true`、`withheldStoredKey=false`、`auth=stored-key` | 通过 |
| `GET /api/models`（新增方法） | `curl /api/models` | 200，同样 `m1,m2` | 200；`ids=["m1","m2"]`、`url=…/v1/models` | 通过 |
| 换地址（`http://127.0.0.1:8797/v1`）+ 没带 key | `curl -X POST /api/models -d '{"provider":"openai","baseUrl":"http://127.0.0.1:8797/v1"}'` | 400，且**网关 B 一条请求都没收到** | 400：`{"error":"换了地址又没带 key：为了不把已存的 key 发给别的主机，请在这个请求里填一次 key（保存后就一直用它）。"}`；网关 B `{"apiCount":0,"requests":[]}` | 通过 |
| 同上，网关 B 计数器 | `GET :8797/__stats` | `apiCount=0` | `{"name":"B","apiCount":0,"requests":[]}` | 通过 |

> 说明：`sameOrigin` 只认 protocol+host+port，所以「换个路径」不算换源，「换个端口」才算。我用的 8797 与已存的 8798 是不同源，判定路径被真实走到了。
> `GET /api/models` 不读 body，等价于「按已存设置再拉一次」；未传 `provider` 时用 `stored.provider`。

### 3.4 安全（检查项 4）

| 检查项 | 命令 | 期望 | 实际 | 结论 |
|--------|------|------|------|------|
| 非回环 Host | 原始 http `GET /api/health`，头 `Host: evil.example` | 403 | 403 `{"error":"只接受 127.0.0.1 / localhost 访问（收到 Host: evil.example）"}` | 通过 |
| 回环 Host（对照） | `Host: localhost:8799` | 200 | 200 `{"ok":true,…}` | 通过 |
| `text/plain` 写设置 | 原始 http `PUT /api/settings`，`content-type: text/plain;charset=utf-8`，body `{"provider":"fake"}` | 415 | 415 `{"error":"请求体必须是 application/json"}`，且之后 `provider` 仍是 `openai`（没被改） | 通过 |
| `text/plain` 拉模型 | 原始 http `POST /api/models`，`content-type: text/plain` | 415 | 415 同上 | 通过 |

（`Host` 头没法用 `fetch` 覆盖，这两条是用 `node:http` 直接发的原始请求。）

### 3.5 界面矩阵（检查项 5）

被测实例：**8787 的既有实例**（只用 GET）。角色 id 取自 `GET /api/characters` → `66a842c7-6211-4212-90e0-8f495f05e1cb`；会话 id 取自 `GET /api/chats` 中 `messageCount=4` 的 `fc07f65d-d950-4380-a9db-41aa010682c7`。

统一命令形状（`--pre-wait` 给异步路由/接口留时间，暗色用 `--dark` + `?theme=dark` 双保险）：

```powershell
node tools/shot.mjs --url 'http://127.0.0.1:8787/?theme=light#/' --out docs/shots/e2e-home-light.png `
  --viewport 1280x900 --pre-wait 500 --wait 800
# 设置弹层：--click '#open-settings' --wait 1200
# 手机档：--viewport 390x844
```

| 截图 | 视图 | 视口 | bytes | consoleErrors | pageErrors | logErrors | blank | 结论 |
|------|------|------|-------|---------------|------------|-----------|-------|------|
| `e2e-home-light.png` | 首页 `#/` | 1280x900 | 84866 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-home-dark.png` | 首页 `#/` | 1280x900 | 79299 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-card-light.png` | 角色页 `#/c/<id>` | 1280x900 | 144144 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-card-dark.png` | 角色页 `#/c/<id>` | 1280x900 | 138499 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-chat-light.png` | 对话 `#/chat/<id>` | 1280x900 | 93374 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-chat-dark.png` | 对话 `#/chat/<id>` | 1280x900 | 93972 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-settings-light.png` | 设置弹层（`--click #open-settings`） | 1280x900 | 106436 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-settings-dark.png` | 设置弹层 | 1280x900 | 103268 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-editor-light.png` | 编辑器 `#/edit/<id>` | 1280x900 | 57166 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-editor-dark.png` | 编辑器 `#/edit/<id>` | 1280x900 | 57488 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-mobile-home.png` | 首页（手机） | 390x844 | 45501 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-mobile-chat.png` | 对话（手机） | 390x844 | 73478 | `[]` | `[]` | `[]` | false | 通过 |
| `e2e-prompt-inspect.png` | 对话 + 提示词检查器 | 1280x900 | 93954 | `[]` | `[]` | `[]` | false | 通过 |

13 张全部 `consoleErrors`/`pageErrors`/`logErrors` 为空数组（**没有非空项，无需贴失败原文**），最小 45501 B（44.4KB）> 20KB，`blank=false`。

我另外抽查了 4 张的实际画面（不是只看字节数；第 5 张 `e2e-prompt-inspect.png` 见 §3.6）：

- `e2e-settings-light.png`：弹层标题「模型设置」，快速配置 chips（DeepSeek 官方 / OpenCode Go / OpenCode Zen / OpenRouter / Anthropic 官方 / Google Gemini / 本地 Ollama / 本地 LM Studio / 内置假模型（演示）），Base URL `https://api.deepseek.com/v1`，模型 `deepseek-flash`，API Key 显示 `sk-5 • • • • 4ffb（已保存，留空不改）`，自定义请求头 `x-opencode-session: caveduck-local`，页脚固定「已配置 key」+ 取消/保存。
- `e2e-chat-dark.png`：暗色真正生效（`color-scheme: dark`），状态栏条、消息气泡、底部「提示词预算 / 看全文」、输入区都正常。
- `e2e-editor-light.png`：左栏 12 段索引（基础字段 / 外貌 / 过往 / 性格 / 说话方式 / 习惯与小动作 / 日常 / 世界观 / 与玩家的关系 / 秘密 / 写作要求 / 对外简介 / 状态栏），右侧表单，右上「保存」，顶部 `0/12 段已填 · 保存后才进提示词`。
- `e2e-mobile-home.png`：390×844 下侧栏收起，`卡库 / 全部角色 / 1 张卡 · 本地 SQLite，不上传`、`接着上次` 两条、卡片单列。

### 3.6 提示词检查器出现「分段」（检查项 6）

两条独立证据，都用 8787 的同一个会话（只读：`prepare()` 不写库、不调上游，见 `src/service/chat.js:178`）。

**(a) 截图 + 真实鼠标点击**：`node tools/shot.mjs --url '…?theme=light#/chat/<id>' --pre-wait 900 --click '#prompt-inspect' --wait 1500` → `e2e-prompt-inspect.png`（93954 B，无控制台错误）。画面里弹层「发给模型的全文」正文可见 `—— 分段 ——`，下面 `✔ system_base 67 tok` / `✔ writing_rules 92 tok` / `✘ world 0 tok（空）` / `✔ character 1522 tok`，顶部 `预算 12000 · 估算 2241 · 历史 4/4`。

**(b) 自己的 CDP DOM 断言**（`%TEMP%\caveduck-e2e-e2e2\ui-eval.mjs`，同一套无头 Edge，只做 `Runtime.evaluate`）：

```json
{
  "ok": true,
  "dialogOpen": true,
  "hasSegmentsWord": true,
  "segHeader": "── 分段 ──",
  "segSample": ["", "✔ system_base  67 tok", "你在一场持续的互动叙事里扮演场景中的人物，并负责旁白。"],
  "meta": "预算 12000 · 估算 2241 · 历史 4/4",
  "textLength": 8636,
  "buttonBox": { "w": 49, "h": 26 }
}
```

## 4. API 断言总表（29 条，全过）

由 `%TEMP%\caveduck-e2e-e2e2\api-checks.mjs` 输出（stdout 是单份 JSON，stderr 是人读的 PASS 行），退出码 0、`{"ok":true,"total":29,"failed":0}`：

```
PASS  建角色 201                                  PASS  PUT /api/settings 200
PASS  建会话 201                                  PASS  回读 provider=openai 且 sources.provider=file
PASS  回读 key 已打码（••••）且 hasKey=true        PASS  自定义请求头落进设置
PASS  POST /api/models 200                        PASS  items 按 id 排序为 m1,m2
PASS  url 打到假网关 A 的 /v1/models               PASS  用了已存 key（usedStoredKey=true / auth=stored-key）
PASS  GET /api/models 200 且同样返回 m1,m2         PASS  换地址不带 key → 400
PASS  换地址不带 key → 假网关 B 计数器为 0          PASS  网关 A 收到 GET /v1/models
PASS  网关 A 收到 Authorization: Bearer …          PASS  网关 A 收到 x-opencode-session: e2e
PASS  POST 消息 → 200 text/event-stream            PASS  SSE 有 delta 且正文来自假网关
PASS  SSE 无 error 事件                            PASS  网关 A 收到 POST /v1/chat/completions
PASS  会话请求带 x-opencode-session: e2e            PASS  会话请求带 Authorization: Bearer …
PASS  会话请求 content-type 是 application/json     PASS  会话里落了 user + assistant 两条
PASS  Host: evil.example → 403                     PASS  Host: localhost:PORT → 200（对照）
PASS  PUT /api/settings (text/plain) → 415          PASS  POST /api/models (text/plain) → 415
PASS  415 之后设置没被改（provider 仍是 openai）
```

## 5. 复现步骤（按顺序，全部可以照抄）

1. `C:\Temp\caveduck-e2e-e2e2\{data-a,logs}`，把 `gateway.mjs` / `api-checks.mjs` / `ui-eval.mjs` 放进这个目录（本次收尾已删，内容要点见 §6）。
2. 起临时实例 A（`--fake`，`CAVEDUCK_DATA` + `CAVEDUCK_DB` + `PORT=8799`）。等 `/api/health` 200。
3. 跑 §3.1 的 GET / PUT / 重启对照（重启 = kill PID 后同一条命令去掉 `--fake`）。
4. 起两个假网关：`node gateway.mjs --port 8798 --log logs/gw-a.jsonl --name A` 与 `--port 8797 … --name B`。
5. `node api-checks.mjs --port 8799 --gw-a 8798 --gw-b 8797`（内部先 `/__reset` 清计数）。
6. 关实例；再按 §3.1 的 `CAVEDUCK_PROVIDER=fake` / `+CAVEDUCK_ENV_FORCE=1` 起两次做环境变量对照。
7. `pwsh -File shots.ps1`（13 条 `node tools/shot.mjs` 循环，输出 `logs/shots.jsonl`）。
8. `node ui-eval.mjs --url 'http://127.0.0.1:8787/?theme=light#/chat/<id>'`。
9. 收尾：kill 自己起的 PID → 删临时目录 → `git status`。

## 6. 用到的临时脚本（已随临时目录删除，要点在此）

- `gateway.mjs`：`node:http`，记录 `{at, method, path, headers, bodyPreview}` 到 jsonl；`/v1/models` 故意返回乱序 `m2,m1`；`/v1/chat/completions` 在 `stream:true` 时吐 3 个 `data:` 增量 + `finish_reason` + `usage` + `[DONE]`，否则回非流式 JSON；`/__stats` 返回 `{name, apiCount, requests}`，`/__reset` 清零。**`/__stats`、`/__reset` 不计入 `apiCount`**，否则「计数器为 0」这条自证不了。
- `api-checks.mjs`：29 条断言，用 `node:http` 而不是 `fetch`（`fetch` 改不了 `Host` 头）。
- `ui-eval.mjs`：无头 Edge + 裸 CDP（Node 24 全局 `WebSocket`），`/json/list` 直接连 page target，`Runtime.evaluate` 里 `awaitPromise` 执行「点 `#prompt-inspect` → 等 `#prompt-full` 出现『分段』」。

## 7. 现场核对（收尾）

- 我起的进程：临时实例 4 次（`--fake` / 无 flag / 环境变量 / 强制）、假网关 2 个 —— 全部已 kill，8797/8798/8799 无监听；`Get-CimInstance Win32_Process` 里剩下的 `node.exe` 只有 8787 实例（PID 10452）、Adobe 与另一个项目的 `main.ts`（都不是我的）。
- 临时目录 `C:\Temp\caveduck-e2e-e2e2` 已删除（删除前用 `Resolve-Path` 核对过是 `C:\Temp\` 下那一个）。
- 8787 既有实例（PID 10452）全程存活，未重启，收尾时 `/api/health` 仍 `{"ok":true,"cards":1,…}`。
- **我造成的** `git status` 净变化只有：`?? docs/notes/e2e-report.md` + `?? docs/shots/e2e-*.png`（13 张）。
- `git status --porcelain -- src web tests tools package.json data` → **无输出**（禁改目录一个都没动）；`data/` 里 `platform.db` 仍是 `2026-11-14 20:27:17`、`settings.json` 仍是 `2026-11-15 07:42:00`，与开工前一致。
- 同一份 `git status` 里**还有别人在并行写的东西，不是我造成的、我也没碰**：`M README.md`、`M HANDOFF.md`、`M docs/07-usage.md`、`?? docs/11-m7-report.md`、`?? docs/12-ui2-report.md`（文档任务 task-3/task-5 同时在进行），以及 `M docs/shots/ui2-*.png` 四个（其中 `ui2-settings.png` / `ui2-settings-dark.png` 在我开工时就已经是 `M`，`ui2-memory.png` / `ui2-mobile-chat.png` 是这期间才变的）。所以「只该多出 `docs/notes/` 与 `docs/shots/e2e-*`」这条要求，**在我这一侧成立**；仓库整体此时并不干净，原因是并行任务。

## 8. 我没验到的部分

1. **真实上游**：DeepSeek / Anthropic / Gemini 的真实 `/models` 返回形状、真实 401/429、真实 SSE 分块差异，全部用假网关验的（只证明了「我方发的头与路径正确、响应解析正确」）。Gemini 的 `x-goog-api-key` 与 Anthropic 的 `anthropic-version` 走的是同一套 `buildHeaders`，但这次没有起对应假网关逐条比对。
2. **`/api/models` 的 20s 超时中断**：只读了代码（`AbortSignal.timeout`），没造一个「挂住不回」的网关去实测中断时延与进程是否干净。
3. **响应式只覆盖两档**：1280×900 与 390×844。中间断点（如 768/1024）、移动端抽屉与遮罩的真实点击（`#rail-open` / `#scrim`）、以及横屏都没点。
4. **暗色下的图片/立绘适配**：`?theme=dark` 生效了，但被测卡没有立绘，图片降亮/边框这类细节没验到。
5. **无障碍**：键盘焦点阱、`dialog` 的 Esc/焦点归还、`aria-*` 是否正确，只有静态代码看过，没有真实键盘遍历。
6. **并发与压力**：所有请求串行；同时开多个 SSE、长会话高 token 下的预算裁剪表现未测。
7. **既有实例的历史数据**：8787 那个会话里的旧回复是 `（本地假模型）我听见你说：「你好」`——说明真实库里混着早期演示模式产生的会话。这不是本轮回归项，但值得知道：`--fake` 时代写进去的假回复至今留在正式库里。
8. `tests/` 全量（351 项）没跑，也不在本任务范围（任务 5/3 负责），本报告只覆盖黑盒行为。
