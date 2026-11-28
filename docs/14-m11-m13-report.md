# M11–M13 报告：向量记忆 / 决策模型 / Caveduck 快抓 / Tavo P0

> 日期：2026-11-28 · 版本：0.12.0 · 验收：`npm test` 463 项全绿

## 0. 一句话

这一轮把「记忆」从纯关键词检索升级成 **FTS + 向量 + 决策规划** 的混合召回，把 Caveduck 抓卡补成
**搜卡 → 自动升级 debug → 连历史一起搬** 的一条链，并按 `docs/13-tavo-parity.md` 的 P0 清单补上了
**宏 / 卡级 post_history_instructions / 正则 / 聊天记录导入导出**。

---

## 1. M11：向量记忆 + 决策模型

### 1.1 协议事实（都是本机实测，不是推断）

| 事实 | 证据 |
|---|---|
| embedding 模型在 `type: "embedding"`，端点是 `api.embeddings.base_url` = `https://opencode.ai/inference/go/openai/v1` | `GET /zen/go/v1/models` 返回的元数据 |
| `POST {base}/embeddings`（OpenAI 兼容）返回 4096 维（qwen3-embedding-8b） | 实测 HTTP 200，`data[0].embedding.length = 4096` |
| decision 模型的 output 模态是 `decision`，`POST /chat/completions` → **400 `ModelProtocolUnsupported`** | 对 gemini-decision-1 / gpt-6-luna-decision 各打一次 |
| decision 只能走 System One：`POST https://opencode.ai/inference/go/systemone/v1/systemone` | 实测 200，返回带概率的 typed answer |
| System One body：`{model, state, questions:{name:{type:'noul'\|'choice'\|'score', instructions, criteria}}}` | `@opencode/ai` 的 `protocols/system-one.js` + 实测 |
| `score` 题可以回小数（0.343 / 0.62），要按最近档位取整 | 实测 |

> 注意：`https://opencode.ai/inference/systemone/v1/systemone`（非 Go）返回 **402 Insufficient balance**，
> Go 订阅必须走 `/inference/go/...` 段。

### 1.2 实现

| 层 | 文件 | 关键点 |
|---|---|---|
| 纯逻辑 | `src/core/vector.js` | Float32 编解码（兼容 `node:sqlite` 的 Uint8Array）、余弦、Top-K、RRF、FNV 指纹 |
| 存储 | `src/store/embeddings.js` + `db.js` 迁移 v3 | 一张 `embedding` 表服务消息与记忆；`(kind, owner_id, model)` 主键；`text_hash` 失效 |
| provider | `src/providers/embeddings.js` / `decisions.js` | 端点推导、批量、错误归一、System One 题目编码/答案解码 |
| 服务 | `src/service/vector.js` / `decision.js` | 增量索引（每轮 96 条）、语义召回、索引进度；决策规划三题 + 启发式兜底 |
| 对话 | `src/service/chat.js` | `planRetrieval()`：决策 → FTS×3 查询 + 向量 + 旧记忆 → RRF；`prepare()` 接受外部召回；`_streamAssistant()` 结束后后台补索引 |

**召回块优先级**：`PRIORITY.retrieval = 82`，高于 `history = 80`。
原因：实测在 105 轮导入卡上，`character`（12 段 debug 卡）+ history 会把 12000 预算吃满，
原先 `retrieval = 55` 的召回块 **100% 被丢掉**（`kept:false, reason:"budget"`）。
调高 + 每条命中截断 300 字后，同一会话的召回块 918 字 / 582 token，`kept:true`。

### 1.3 真机数据（2026-11-28 16:5x，OpenCode Go）

```
# 80 条消息建索引（批量 16，qwen3-embedding-8b，4096 维）
INDEX {"ok":true,"indexed":80,"memIndexed":2,"remaining":109,"model":"qwen3-embedding-8b","ms":11894}

# 决策规划（gemini-decision-1，System One）
NOTE: decision:systemone queries:3 fts:25 vec:9 mem:2
PLAN confidence: {"needMemory":0.7052,"ooc":0.01,"intent":0.9697} intent: act
latencyMs: 791

# 混合召回（真实 105 轮会话，前 80 条已索引）
[vec] 0.4847 #85 assistant ...
[vec] 0.4645 #63 assistant ...
[fts] -3.7843 #145 assistant ...
[mem] 0.3903 #mem-1 ...
retrieval segment: {"chars":918,"tokens":582,"kept":true,"reason":"kept"}
```

第二轮机（同配置）索引 80 条用了 18.4s，属于网关波动；批量 16 时单次 5 个请求左右。

### 1.4 设置与界面

- 设置面板「记忆与决策」：分别勾选启用、拉取 `type=embedding` / `type=decision` 模型、自动填 `api_base`、
  填独立 key、批量大小、两个「测一下」、重建当前会话索引。
- `/api/models` 增加 `types` 过滤与 `target: 'embedding'` 的凭据比对（向量 key 不会被主 key 规则误伤）。
- 实测点击「拉取列表」返回：`gemini-embedding-2 / qwen3-embedding-8b / text-embedding-3-small`，
  并自动填入 `https://opencode.ai/inference/go/openai/v1`。

### 1.5 已知限制

- 向量索引**不做跨会话共享**：`embedding.chat_id` 按会话隔离，避免 A 卡的角色设定串到 B 卡。
- 决策模型只做三题判断，不生成检索词；检索词由 `extractQueries()` 按虚词切块（中文没有分词器，这是取舍）。
- `searchMessages` 的 `minScore = 0.15` 是经验值；不同 embedding 模型的相似度分布不同，换模型后建议先用
  「测一下向量接口」看三个样本的余弦再调。

---

## 2. M12：Caveduck 快速抓卡

对照上一轮对话里列的「2 个 Bug + 3 个断层」逐条修：

| # | 问题 | 修法 | 测试 |
|---|---|---|---|
| 1 | `listRecent` 从 `page=1` 开始，跳过最新一页 | 改 0 基，`page` 原样回传 | `tests/m12.mjs` |
| 2 | 多语言对象被 `String()` 成 `[object Object]` | `pickLocalizedText()`：zh-hans → zh-CN → en → 首个字符串 | 同上 |
| 3 | 个人会话 debug 丢 widget / dice / expressions / world uuid | `merged` 补齐 6 个字段（公开卡优先，debug/session 兜底） | 同上 |
| 4 | 贴角色链接不会自动升级 debug | 有 Cookie 时先查 `last-chat-session/<uuid>`，成功走 debug 并标 `autoUpgraded`；404/异常静默回退 | 同上 |
| 5 | 不能一键搬 chatlogs | `pullChatlogs()` 0 基分页（≤200 页）+ `importCaveduckTurns()` 逐轮写 `state_patch`、最新状态、LTM 摘要、压缩进度 | `tests/m11.mjs` §10 |
| 6 | 没有站内搜卡 | `searchCards()` / `browseCards()` + `POST /api/platform/search|browse` + 拉卡台顶部搜索框 | `tests/m12.mjs` / `m11.mjs` §11 |

`parseCaveduckDebug` 新增 `suggestedPersona`（从 `chat_session.params.asker_name/asker_desc` 按中文前缀提取），
导入卡时可直接落成玩家人设。

---

## 3. M13：Tavo P0 补齐

`docs/13-tavo-parity.md` 的 4 个 P0：

| P0 | 落点 | 行为 |
|---|---|---|
| 宏替换 | `src/core/macros.js` + `buildPrompt({macros})` | 12 个宏；未知宏原样保留；卡字段/世界/人设/记忆/召回/历史/输入全过一遍 |
| 卡级 `post_history_instructions` | `src/core/prompt.js` | 拼在状态协议之后；顺序有测试 |
| 正则规则 | `src/core/regex.js` + 设置 `regexRules` + 卡 `extensions.regex_scripts` | `prompt` / `display` / `both` 三个作用面；非法正则跳过 |
| 聊天记录导入导出 | `src/service/chatIO.js` + `/api/chats/:id/export`、`/api/chats/import` | JSONL 同时写 `mes` 与 `body`，SillyTavern 可直接读；导入兼容 ST 的 `is_user/mes/send_date` |

> 注：`system_prompt` 在 M1 的 `renderCardBlock()` 里已经进了「角色」块，这一轮只补了
> `post_history_instructions` 与其余三项。

---

## 4. 验收

```
npm test
OK  42 / 71 / 58 / 38 / 43 / 28 / 19 / 14 / 38 / 15
M9 结果: 13 PASS, 0 FAIL
M10 结果: 5 PASS, 0 FAIL
M11 结果: 44 PASS, 0 FAIL
M12 结果: 11 PASS, 0 FAIL
M13 结果: 24 PASS, 0 FAIL
合计 463
```

界面回归（零依赖无头 Edge，`consoleErrors/pageErrors` 均为空）：

```
node tools/shot.mjs --url http://127.0.0.1:8799/#/pull --out docs/shots/m11-pull.png --viewport 1440x900
node tools/shot.mjs --url http://127.0.0.1:8799/ --click '#open-settings' --click '#embedding-models-btn' \
  --wait 4000 --out docs/shots/m11-settings.png --viewport 1440x1000
```

- `docs/shots/m11-pull.png`：拉卡台 + 站内搜卡（含「连历史对话一起搬」勾选）。
- `docs/shots/m11-settings.png`：设置面板「记忆与决策」；点击「拉取列表」后真实返回
  3 个 embedding 模型并自动填好 `.../inference/go/openai/v1`。

---

## 5. 没做 / 下一步

- Tavo P1：语音连接、翻译、JS API、工具调用、群聊、表情图、TTS。
- 对话级「导入聊天记录」目前只有 API，还没做拖拽 UI（卡的拖拽导入已有）。
- 向量模型换模型后旧索引保留但不参与检索；没有自动清理旧模型的索引行（用 `embeddingStats` 可查）。
