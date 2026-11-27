# M7 报告：设置优先级回正 + 自定义请求头 + 拉模型列表

> 版本 0.7.0。对应 commit：`41826f3`（后端修复）、`f075948`（前端重做）、`8729d24`（截图工具与截图）。
> 验收：`npm test` → 9 套件 **351 项全绿**（42 + 71 + 58 + 38 + 43 + 28 + 19 + 14 + 38）。
> 本文只写结论与操作；每条结论后面是 `文件:行号` 或可直接跑的命令。

---

## 1. 背景：填了 key，回话的还是本地假模型

症状：界面上把 provider 改成 openai、填好 Base URL 与 key、点保存，界面显示「已保存」；发一条消息，回来的却是「（本地假模型）我听见你说……」。

两个入口叠在一起：

| # | 入口 | 机制 | 现在的代码 |
|---|---|---|---|
| 1 | `npm run start:fake` 留下的环境变量 | 旧版 `--fake` 会往环境里写 `CAVEDUCK_PROVIDER=fake`，进程活着就一直生效 | `src/server.js:13-15` —— 不再写环境变量，只把 `demo` 往下传 |
| 2 | 环境变量无条件压过设置文件 | 旧 `runtimeSettings` 先看 `env[k]`，有值就覆盖 | `src/service/settings.js:259-286` —— 改成只填空缺 |

为什么难查：三处「显示」和一处「实际」可能不一致。

| 观察点 | 旧行为 |
|---|---|
| `/api/settings` | 报文件里的值（`src/server/app.js:292-294`），看着是对的 |
| 真正发请求 | 走环境变量/fake（`src/service/chat.js:90-98`） |
| 启动横幅 | 只打在终端里（`src/server.js:26-36`） |

红队复盘的完整证据在 `docs/notes/m7-review.md`（703 行，含 5 个探针脚本的实测输出）。

---

## 2. 做了什么

### 2.1 优先级：文件赢过环境变量

规则写死在 `src/service/settings.js:6-13`：

```
默认值  <  演示模式（--fake）  <  设置文件  <  环境变量（只填空缺）
```

| 层 | 位置 | 什么时候生效 |
|---|---|---|
| 默认值 | `settings.js:19-39` `DEFAULT_SETTINGS` | 谁都没给 |
| 演示模式 | `settings.js:177-182` | 只在 `demo && !explicit.has('provider')` 时把 provider/model 换成 fake |
| 设置文件 | `settings.js:184-189` | 文件里有这个键就赢，`sources[k]='file'` |
| 环境变量 | `settings.js:266-283` | 仅当该字段「用户没给过」；`CAVEDUCK_ENV_FORCE=1` 才强制（`settings.js:263`） |

「用户给过」的判定：`isProvided()`（`settings.js:244-252`）—— 显式写过（哪怕写成空串/空对象）就算给过；否则看值是否偏离默认值。

| 场景 | 旧 | 新 |
|---|---|---|
| 文件 `provider=openai`，环境 `CAVEDUCK_PROVIDER=fake` | 环境赢 → fake | 文件赢 → openai |
| 文件 `model=deepseek-chat`（正好等于默认值），环境 `CAVEDUCK_MODEL=x` | 判定「没配过」→ 环境赢 | 文件赢（显式集合里有 model） |
| 文件没存 provider，`--fake` 启动 | fake | fake，且 `sources.provider=demo`、`notes` 有一条说明 |
| 文件 `apiKey=''`（用户点了清除），环境 `CAVEDUCK_API_KEY=sk-x` | 环境把它填回来 | 仍然是空（清空就是清空） |
| 同上，但加 `CAVEDUCK_ENV_FORCE=1` | — | 环境强行赢，并写一条 note 告诉前端 |

### 2.2 红队审出的三个致命

| 编号 | 问题 | 修复位置 | 关键点 |
|---|---|---|---|
| F1 | `chat.runtime()` 用 `{...settings, ...overrides}` 合并，对象展开丢掉不可枚举的 `Symbol` meta，`explicit` 变空集 → 环境变量在**真实发请求那条路**上照样压过文件 | `settings.js:231-241` 新增 `mergeSettings()`；`chat.js:90-98` 改用它 | 合并保留 `sources`/`explicit`，会话级覆盖记成 `sources[k]='chat'` |
| F2 | `--fake` 下点一次保存，demo 层的 `provider:'fake'` 被当基底写进 `settings.json`，之后普通启动也是 fake，且界面不再提示 | `settings.js:199`（基底 `demo:false`）+ `settings.js:209-214`（稀疏落盘）+ `web/app.js:1401-1410`（前端不提交 demo 值） | 只写「本来就有的 + 这次改的」键，不把满屏默认值物化 |
| F3 | `POST /api/models` 把已存 apiKey 附到**调用方指定的任意 baseUrl**，一次性草稿、不落盘、不留痕 | `app.js:139-147`（`sameOrigin`）+ `app.js:314-323`（同源才带 key）+ `app.js:174-179`（Host 白名单）+ `app.js:88-93`（强制 `application/json`） | 换地址又没带 key → 400，且请求根本不发出去 |

F1 的连带收益：`ChatService.provider` getter（`chat.js:83-87`）与 `runtime(chat).provider` 不再分裂。

### 2.3 自定义请求头

`normalizeHeaders()`（`src/service/settings.js:74-105`）—— 输入可以是 `"Key: Value"` 多行文本或对象，输出统一的小写对象：

| 规则 | 行号 | 行为 |
|---|---|---|
| 名字统一小写 | `settings.js:91` | `X-Opencode-Session` → `x-opencode-session` |
| 名字字符集 | `settings.js:66` | 只认 RFC 9110 token，`x note`（带空格）直接 400 |
| 值只留 ASCII | `settings.js:67, 97-99` | 值里出现中文/全角 → 400，错误话说「中文/全角字符会让 fetch 直接报错」 |
| 空值丢弃 | `settings.js:93-94` | `authorization: ''` 不会变成一个空头 |
| 禁用头 | `settings.js:71` | `host` / `content-length` / `connection` / `transfer-encoding` / `upgrade` / `expect` 由运行时管理 |
| 上限 | `settings.js:68-69, 100-101` | 单值 2048 字符、最多 40 个 |
| 注释与空行 | `settings.js:78-81` | 以 `#` 开头的行跳过（可以在面板里写说明） |

拼装顺序在 `src/providers/auth.js:32-47`：默认头 → 若自定义头里已有鉴权就不补 key → **自定义头最后合并**（可以覆盖 `content-type`）→ Anthropic 补 `anthropic-version`（用户给了就听用户的）。

| 厂商 | key 放哪 | 判定「缺 key」 |
|---|---|---|
| openai | `authorization: Bearer <key>`（`auth.js:39`） | `!apiKey && !hasAuthHeader(headers)`（`openai.js:73`） |
| anthropic | `x-api-key` + `anthropic-version: 2023-06-01`（`auth.js:37, 43-46`） | 同上（`anthropic.js:79`） |
| gemini | 只走 `x-goog-api-key` 头，**不进 URL**（`gemini.js:51, 56, 72-75`） | 同上（`gemini.js:51`） |

OpenCode Go 的坑固化成了预设：`src/providers/gateways.js:19-26` —— `baseUrl=https://opencode.ai/zen/go/v1`、`headers={'x-opencode-session':'caveduck-local'}`。缺这个头直接 400 `MissingSessionID`，界面上看不出原因。

前端有 3 个「请求头预设」按钮（`web/app.js:1247-1251`）：OpenCode Go / OpenRouter 统计头 / Anthropic 版本。点一下往 textarea 追加一行，保存时按行解析（`app.js:1218-1228`）。

### 2.4 拉模型列表

`POST /api/models`（也可 `GET`）→ `src/server/app.js:306-351`。三家的列表接口形状不同，`src/providers/models.js` 消化成同一个形状 `{ items:[{id,label,contextLength,…}], total, url }`：

| provider | 请求 | 解析 | 行号 |
|---|---|---|---|
| openai | `GET {base}/models` | `data` / `models` / 裸数组都吃；`context_length`/`context_window`/`max_context_length` 三选一 | `models.js:59-71` |
| anthropic | `GET {base}/models?limit=1000` | `data[].display_name` | `models.js:74-83` |
| gemini | `GET {base}/models` | 去掉 `models/` 前缀；`supportedGenerationMethods` 里没有 `generateContent` 的过滤掉（embedding 不进列表） | `models.js:86-102` |
| fake | 本地常量 | 两个假模型 | `models.js:104-113` |

共同行为：按 id 排序 + 去重（`models.js:18-29`）；20 秒超时（`models.js:31-39`）；上游非 2xx 带状态码和 body 片段回来（`models.js:41-48`）；返回不是 JSON 就说「地址可能填错了」（`models.js:49-53`）。

**草稿值语义**（`app.js:304-351`）—— 这是这块最需要记住的部分：

| 输入 | 会用哪份凭据 | 落盘吗 |
|---|---|---|
| 只给 `provider`（body 没 `baseUrl`） | 已存配置（`auth: 'stored-key'`） | 不 |
| 给 `baseUrl`，与原地址同源 | 已存的 key 与 headers（`usedStoredKey: true`） | 不 |
| 给 `baseUrl`，换了个源，**没带 key** | 不带已存 key → 400「换了地址又没带 key」 | 不，且请求不发 |
| 给 `baseUrl`，换源，body 里带 `apiKey` | 只用草稿 key（`auth: 'draft-key'`） | 不 |
| body 带 `headers` | 用 body 的 headers；不带就沿用已存的（仅同源） | 不 |

响应里三个字段直接说明这次用了谁的凭据：`usedStoredKey` / `withheldStoredKey` / `auth`（`app.js:343-345`）。

前端行为（`app.js:1352-1388`）：拿不到列表就把错误显示在「模型」输入框下面（`#model-hint`），拿到就把 id 塞进 `<datalist>`，模型框留空时自动填第一个。

### 2.5 来源标记、打码与提示

- `sources` 每个字段一个：`default` / `demo` / `file` / `env:CAVEDUCK_*` / `chat`（`settings.js:145-147` 读取，`185`、`205`、`237`、`274` 赋值）。
- 前端把来源画在字段名后面（`web/app.js:1231-1245`）：`env:XXX` → 红字「XXX 覆盖」，`demo` → 「演示」，`default` → 「默认」，`file` 不显示（最常态，不打扰）。
- key 只回显前 4 + 后 4 位（`settings.js:289-299`）；前端把打码串原样回传时，`PUT` 直接丢掉这个字段（`app.js:298-299`），不会把 `sk-5••••4ffb` 存成 key。
- `notes` 数组：演示模式说明（`settings.js:191-193`）、`CAVEDUCK_ENV_FORCE` 覆盖说明（`settings.js:282`）、`CAVEDUCK_HEADERS` 坏 JSON 警告（`settings.js:276`）。前端显示在设置面板顶部（`app.js:1304-1308`）。

### 2.6 安全边界（本机单用户，但仍然校验来源）

| 闸 | 位置 | 效果 |
|---|---|---|
| Host 白名单 | `app.js:133-137, 174-179` | 只认 `127.0.0.1` / `localhost` / `[::1]`，其余 403（挡 DNS rebinding） |
| 强制 `application/json` | `app.js:85-93` | 其他 content-type → 415（挡「text/plain 免预检」的跨站写入） |
| 换源不带已存 key | `app.js:316-323` | 见 2.4 |
| 请求头注入 | `settings.js:95-101` | 名字/值正则 + 禁用头 |

启动横幅（`src/server.js:26-36`）现在会明说在跟谁说话：

```
caveduck-platform · http://127.0.0.1:8787
模型:   openai · deepseek-chat · https://api.deepseek.com/v1 · 有 key
数据库: …\data\platform.db
卡库:   …\data
已有卡: 1 张
```

没有 key 时多一行提示，`notes` 里的内容也会逐条打印（`server.js:36`）。

---

## 3. 怎么验证

### 3.1 全量测试

```powershell
cd C:\Users\whp18\dev\caveduck-platform
npm test
```

| 套件 | 项数 | 覆盖 |
|---|---|---|
| `tests/m0.mjs` | 42 | 数据层 / 迁移 / FTS |
| `tests/m1.mjs` | 71 | 卡系统 / PNG / CHARX / JSON |
| `tests/m2.mjs` | 58 | 提示词管线 / SSE / 会话 |
| `tests/m3.mjs` | 38 | 状态栏 |
| `tests/m4.mjs` | 43 | 记忆压缩 |
| `tests/m5.mjs` | 28 | 12 段 + 编辑器 |
| `tests/m6.mjs` | 19 | 重生成 / 续写 / 编辑 / 检查器 |
| `tests/providers.mjs` | 14 | 三家 provider 事件契约 |
| `tests/m7.mjs` | 38 | 本文这一轮 |
| **合计** | **351** | |

CI 也是逐套件一步（`.github/workflows/test.yml`），外加 `node --check` 扫全部 `.js/.mjs`。

### 3.2 `tests/m7.mjs` 的 38 项在验什么

| 组 | 项数 | 验的东西 |
|---|---|---|
| 1 请求头拼装 | 3 | 自定义头优先且能覆盖 content-type；已有 Authorization 时不补空 key；三家鉴权头位置不同 |
| 2 拉模型列表（mock fetch） | 7 | openai 解析+排序去重、裸数组/`models` 字段、anthropic 版本头、gemini 不进 URL 的 key、自定义头覆盖 key 头、4xx 变明确错误、fake 有本地列表 |
| 3 三家真的把头发出去 | 4 | 抓 `fetch` 的 `init.headers`：自定义头在、Bearer 在、anthropic-version 可覆盖、gemini 不带 `?key=` |
| 4 端到端 | 1 | 真起一个本地网关（`m7.mjs:242-266`），断言网关**实际收到**的头与 body |
| 5 HTTP | 14 | `/api/settings` 的 sources/demoMode、存了 openai 后 demo 不压回、打码 key 不回写、非法头 400、`/api/models` 四种草稿组合、`text/plain` 415、`Host: evil.example` 403、`GET /api/models` |
| 6 网关预设 | 2 | OpenCode Go 的 baseUrl 与 `x-opencode-session`；预设指向的 provider 都真实存在 |
| 7 回归 | 7 | F1（`m7.mjs:465-498`）、F2（`:500-510`）、S1 清空不被环境变量填回、S6 未知 provider 存不进、S4 body=null 不 500、S2 全角头存不进 |

### 3.3 手验：优先级（不动你正在跑的那个实例）

```powershell
cd C:\Users\whp18\dev\caveduck-platform
$d = "$env:TEMP\cd-m7-pri"; New-Item -ItemType Directory -Force $d | Out-Null
$env:CAVEDUCK_DATA = $d; $env:PORT = 8799
node src/server.js --fake
# 另开一个窗口：
curl.exe -s http://127.0.0.1:8799/api/settings | ConvertFrom-Json | Select provider, demoMode, hasKey
curl.exe -s -X PUT http://127.0.0.1:8799/api/settings -H "content-type: application/json" `
  -d '{"provider":"openai","baseUrl":"http://127.0.0.1:1/v1","model":"m1","apiKey":"sk-test"}'
curl.exe -s http://127.0.0.1:8799/api/settings | ConvertFrom-Json | Select provider, @{n='src';e={$_.sources.provider}}
Get-Content "$d\settings.json"      # 里面不该出现 "fake"
```

期望：第一次 `provider=fake`、`src=demo`；PUT 之后 `provider=openai`、`src=file`；文件里 `provider` 是 `openai`。

实测（本轮真跑过）：

```
demo GET : provider=fake  demoMode=True  hasKey=False
PUT 之后 : provider=openai  src=file
settings.json: {"provider":"openai","baseUrl":"http://127.0.0.1:1/v1","model":"m1","apiKey":"sk-test"}
                ↑ 只有这 4 个键，没有 fake，也没有把其它默认值一起写进来（稀疏落盘）
```

最后一行同时验证了 F2：演示模式给的 `provider=fake` 没被写进文件。停掉实例、**不带 `--fake`** 再起一次，仍然是 `openai`。

### 3.4 手验：拉列表不把 key 寄出去

接着 3.3 那个实例（它已存 `baseUrl=http://127.0.0.1:1/v1`、`apiKey=sk-test`）：

```powershell
# a) 不换地址：会拿已存的 key 去试，地址不通 → 502（说明真的去发了）
curl.exe -s -X POST http://127.0.0.1:8799/api/models -H "content-type: application/json" -d '{}'
# b) 换成另一个地址又没带 key → 400，请求根本没发出去
curl.exe -s -X POST http://127.0.0.1:8799/api/models -H "content-type: application/json" -d '{"baseUrl":"http://127.0.0.1:2/v1"}'
```

实测输出（本轮真跑过）：

```
a) 502 {"error":"拉取失败：连不上 http://127.0.0.1:1/v1/models：fetch failed", ...}
b) 400 {"error":"换了地址又没带 key：为了不把已存的 key 发给别的主机，请在这个请求里填一次 key（保存后就一直用它）。"}
```

`tests/m7.mjs:379-386` 就是用 b) 这个断言，并检查假网关一次请求都没收到。

### 3.5 手验：两道安全闸

```powershell
# Host 不是本机 → 403（curl 要显式改 Host）
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:8799/api/settings -H "Host: evil.example"
# text/plain 的 POST → 415
curl.exe -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:8799/api/models -H "content-type: text/plain" -d "{}"
```

### 3.6 手验：请求头真的到了网关

不需要外网。照 `tests/m7.mjs:242-266` 起一个 `node:http` 假网关，把 baseUrl 指过去、`headers` 写 `x-opencode-session: e2e`，发一条消息，看网关记录的 `req.headers` 里有没有这个头 + `authorization`。

---

## 4. 已知取舍

| 取舍 | 说明 | 代码 |
|---|---|---|
| 仍然不做鉴权 | 单个本机用户模型不变；做的是**来源校验**，不是登录 | `app.js:174-179` 只有 Host 白名单，没有 Origin 校验、没有 CSRF token |
| 环境变量仍然会填空缺 | 这是设计（方便临时换 key），但排查时容易误判「谁是最终值」→ 靠 `sources` + 启动横幅 | `settings.js:266-283` |
| 20 秒超时不可配 | 拉列表固定 20s，`/api/models` 不传 `timeoutMs` | `models.js:31` |
| 拉列表不落盘 | 草稿值只在这一次请求里生效，成功失败都不改 `settings.json` | `app.js:314-323` |
| 模型列表不缓存 | 每次点「拉取列表」都真打一次网关 | `app.js:1352-1388` |
| 会话级 `provider` 只影响报告 | `runtime(chat)` 会带上会话覆盖的 provider，但流式用哪个模块由 `ChatService.provider`（全局）决定 | `chat.js:83-87` vs `chat.js:374`；检查器显示见 `app.js:873` |
| Gemini 的 key 不再进 URL | URL 会进日志/referer/报错文本，统一走 `x-goog-api-key` | `gemini.js:56, 72-75` |
| fake 仍是可选项 | 演示用，不是「没配 key 就偷偷降级」：只有 `--fake` 且文件里没存过 provider 才会出现 | `settings.js:177-182` |

没做的事：请求头的「编辑已有值」表单（现在是一个 textarea，靠文本行编辑）；模型列表的搜索/分组（只有 datalist 自动补全）；`/api/models` 的并发去重（连点两次就是两次请求）。
