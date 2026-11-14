# 实施计划：Caveduck 本地平台

> 配套：`01-research.md`（调研与实测）、`03-m1-report.md`（M1 报告）、`spike/`（可复跑验证）
> 现有底座：`C:\Users\whp18\dev\misthill-local`（单卡版，1646 行，已跑通）
> **进度：M0 数据层 ✅（42 项验收）· M1 卡系统 ✅（71 项验收）· M2 未开始。**

---

## 0. 一句话架构

**分层拼装 + 事件流 + 声明式状态**：
一次请求 = 卡 + 世界 + 记忆 + 导演 + 历史 + 状态栏协议，
由「提示词管线」按优先级组装；输出经「状态解析器」拆成正文与状态，
状态回写数据库，下一轮再参与组装。

---

## 1. 功能矩阵（P0 / P1 / P2）

### P0 — 没有它就不成立

| # | 功能 | 验收标准 |
|---|---|---|
| 1 | 角色卡增删改查 | 能新建空卡、编辑 12 个 section、删除、复制 |
| 2 | 卡导入导出 | PNG（ccv3 块）/ JSON / CHARX 三种格式互转，SillyTavern 能读 |
| 3 | 会话列表 + 历史 | 每个角色下多会话，可重命名、置顶、删除、导出 |
| 4 | 流式对话 | SSE，首字 < 2s，可中止 |
| 5 | 状态栏 widget | 模板 + 变量 + 标签三件套，渲染无残留 `{{}}` |
| 6 | 自定义 API | base_url / api_key / model / 温度 全部可配，支持 OpenAI 兼容 |
| 7 | 记忆：窗口 + 摘要 | 超窗自动压缩，摘要参与后续提示 |
| 8 | 玩家 persona | 名字 / 外貌 / 性格 / 来由，参与提示，可多套切换 |

### P1 — 决定它好不好用

| # | 功能 | 说明 |
|---|---|---|
| 9 | 世界设定独立实体 | 一个世界挂多张卡（原站已验证有这层） |
| 10 | 检索式记忆 | FTS5 逐字切分，按关键词召回旧轮次 |
| 11 | 记忆分层 | key-moments / locked-notes / facts / character-states 四类，locked 不参与压缩 |
| 12 | 多开场白 | 每张卡 N 个 prologue，开局可选 |
| 13 | 重新生成 / 续写 | reroll、continue，保留原回复可对比 |
| 14 | 消息编辑 | 改任意一条历史，后续重新生成 |
| 15 | 快捷回复库 | 预设 prompt 片段，`/关键词` 触发 |
| 16 | 提示词检查器 | 展示本轮实际发给模型的完整 messages + token 估算 |
| 17 | 多 provider | OpenAI 兼容 + Anthropic 原生 + Gemini 原生 |

### P2 — 有余力再做

| # | 功能 |
|---|---|
| 18 | 导演层（先规划后写，pacing hold/push） |
| 19 | 表情图 / 立绘切换 |
| 20 | 群聊（多角色同场） |
| 21 | TTS / 出图 |
| 22 | 向量检索（本地 embedding） |
| 23 | 卡市场 / 分享链接 |

---

## 2. 技术选型

| 层 | 选择 | 理由 | 放弃的方案 |
|---|---|---|---|
| 运行时 | **Node 24.16** | 已有；`node:sqlite` 内置，省掉编译 | Bun（本机不稳） |
| 数据库 | **`node:sqlite` + WAL** | [实测] 5000 条 266ms；零依赖 | better-sqlite3（要编译，4GB 内存吃紧）；Postgres（太重） |
| HTTP | **`node:http` 手写路由** | 零依赖；单用户本地服务不需要框架 | Fastify / Express（多一层依赖，收益小） |
| 前端 | **原生 ES 模块 + 单页** | 无构建步骤，改完刷新即可 | React / Vite（本机内存不够跑 dev server + 浏览器） |
| 卡格式 | **chara_card_v3 为准，v2 兼容读** | 生态标准，可直接和 SillyTavern 互通 | 自定义格式（锁死自己） |
| 流式 | **SSE** | 单向推送够用；比 WebSocket 简单 | WebSocket（要处理重连） |
| 检索 | **FTS5 + 逐字切分** | [实测] 两字词可用 | trigram（漏两字词）；jieba（要编译） |
| 鉴权 | 本地无鉴权，绑定 127.0.0.1 | 单用户 | —— |

---

## 3. 项目架构

```
caveduck-platform/
├─ src/
│  ├─ core/                      # 纯逻辑，不碰 IO
│  │  ├─ card.js                 # 卡解析 / 校验 / v2↔v3 转换
│  │  ├─ png.js                  # PNG 块读写（ccv3 / chara）
│  │  ├─ charx.js                # CHARX(zip) 打包解包
│  │  ├─ prompt.js               # 提示词管线（见 §4）
│  │  ├─ state.js                # 状态块解析 + 合并 + 模板渲染
│  │  ├─ memory.js               # 分层记忆：窗口 / 摘要 / 检索 / 锁定
│  │  └─ tokens.js               # token 估算（中文按 2.2 字符/token）
│  ├─ store/
│  │  ├─ db.js                   # 连接 + 迁移（user_version）
│  │  ├─ characters.js
│  │  ├─ chats.js
│  │  ├─ messages.js
│  │  ├─ memories.js
│  │  └─ search.js               # FTS5 逐字切分
│  ├─ providers/
│  │  ├─ openai.js               # OpenAI 兼容（DeepSeek / OpenRouter / 本地）
│  │  ├─ anthropic.js
│  │  ├─ gemini.js
│  │  └─ index.js                # 统一接口 stream(messages, opts)
│  ├─ server/
│  │  ├─ app.js                  # 路由注册
│  │  ├─ routes/
│  │  │  ├─ characters.js
│  │  │  ├─ chats.js
│  │  │  ├─ chat-stream.js       # 核心：组装 → 调用 → 解析 → 落库
│  │  │  ├─ import-export.js
│  │  │  └─ settings.js
│  │  └─ sse.js
│  ├─ cli/
│  │  ├─ import.js               # 命令行导入卡
│  │  └─ migrate.js
│  └─ server.js                  # 入口
├─ web/
│  ├─ index.html                 # 单页
│  ├─ app.js                     # 路由 + 状态
│  ├─ views/                     # 聊天 / 卡列表 / 卡编辑器 / 设置
│  ├─ components/                # 消息气泡 / 状态栏 / 抽屉
│  └─ style.css
├─ data/
│  ├─ platform.db
│  └─ assets/                    # 卡图、表情图
├─ docs/
└─ spike/
```

### 数据模型

```sql
-- 世界（独立实体，可挂多张卡）
CREATE TABLE world (
  id TEXT PRIMARY KEY, name TEXT, description TEXT,
  lorebook_json TEXT DEFAULT '{}',
  created_at INTEGER, updated_at INTEGER
);

CREATE TABLE character (
  id TEXT PRIMARY KEY,
  world_id TEXT REFERENCES world(id),
  name TEXT, nickname TEXT,
  card_json TEXT NOT NULL,               -- 完整 chara_card_v3，单一真源
  avatar_path TEXT,
  tags_json TEXT DEFAULT '[]',
  created_at INTEGER, updated_at INTEGER
);

CREATE TABLE personal (
  id TEXT PRIMARY KEY, name TEXT,
  persona_json TEXT,                     -- 玩家角色（可多套）
  is_default INTEGER DEFAULT 0
);

CREATE TABLE chat (
  id TEXT PRIMARY KEY,
  character_id TEXT REFERENCES character(id),
  personal_id TEXT REFERENCES personal(id),
  title TEXT,
  state_json TEXT DEFAULT '{}',          -- 状态栏变量（累积）
  summary TEXT DEFAULT '',               -- 滚动摘要
  settings_json TEXT DEFAULT '{}',       -- 模型 / 温度 / 长度
  pinned INTEGER DEFAULT 0,
  created_at INTEGER, updated_at INTEGER
);

CREATE TABLE message (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT REFERENCES chat(id),
  role TEXT,                             -- user | assistant | system
  body TEXT,                             -- 正文（已剥离状态块）
  raw TEXT,                              -- 原始输出（含状态块）
  state_patch_json TEXT,                 -- 本轮状态增量
  meta_json TEXT,                        -- usage / model / 耗时
  created_at INTEGER
);

-- 分层记忆
CREATE TABLE memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT REFERENCES chat(id),
  kind TEXT,        -- summary | key_moment | locked_note | fact | character_state
  content TEXT,
  pinned INTEGER DEFAULT 0,              -- 锁定：不参与压缩
  created_at INTEGER
);

CREATE VIRTUAL TABLE message_fts USING fts5(
  body, chat_id UNINDEXED, tokenize='unicode61'   -- 写入前逐字切分
);
```

**迁移策略**：`PRAGMA user_version` 递增，`db.js` 维护 `MIGRATIONS[]`，启动时按版本执行。

---

## 4. 提示词管线（核心设计）

按**优先级从高到低**组装，超预算时从最低优先级开始砍：

```
[0] 系统基底        固定文案：你是叙事者…
[1] 写作规则        narration / speak 规则、长度、禁用词
[2] 世界设定        world.description + 命中的 lorebook 条目
[3] 角色卡          description / personality / scenario / mes_example
[4] 玩家 persona    名字 / 外貌 / 性格 / 来由
[5] 长期记忆        summary + locked_notes + facts + character_states
[6] 检索命中        按当前输入 FTS 召回的历史片段（P1）
[7] 近期历史        最近 N 轮原文
[8] post-history    状态栏协议（必须最后，遵从率最高）
[9] 当前输入        用户这一条
```

每段实现为：

```js
{ key, priority, build(ctx) -> string|null, tokens }
```

管线负责：组装 → 算 token → 超预算裁剪 → 输出 messages 数组 + 报告（供检查器展示）。

**为什么这样做**：原站 `prompt-editor` 的 partials / recipes 就是这个思路；
做成代码里的有序段，比可视化编辑器简单一个数量级，且能用测试锁住。

---

## 5. 记忆系统设计

三层，逐层替换：

| 层 | 内容 | 何时写 | 参与提示 |
|---|---|---|---|
| **最近窗口** | 最近 8–24 轮原文 | 每轮 | 全量 |
| **滚动摘要** | 200–400 字叙事摘要 | 超窗时压缩最老一段 | 每次 |
| **检索片段** | 按关键词召回的历史原句 | 每轮按输入检索 | Top 3–5 |

两类**特殊记忆**：

- `locked_note`：用户手动钉住，**永不参与压缩**（原站同名功能）
- `fact` / `character_state`：结构化 KV，直接进提示，不做摘要

**压缩策略**（已在 misthill-local 验证）：保留最近 8 条原文 → 其余压成摘要 → 新摘要合并旧摘要。
未验证项：100+ 轮后的漂移。

---

## 6. 状态栏实现

三件套：

```js
widget = {
  template: '<div>…{{DATE}}…{{AFF_A}}…{{txt_schedule}}…</div>',
  labels:   { txt_schedule: '时间表', txt_1: '晨祷' },   // 模型不可覆写
  entries:  ['DATE', 'TIME', 'SCH1', …, 'AFF_A'],        // 模型可填
}
```

- 模型每轮输出 ` ```state JSON``` `，只含变化的字段
- 服务端 `Object.assign(state, patch)`，未变化的沿用
- 渲染时 `txt_*` 一律取 labels，其余取 state，缺失填空串
- 漏写时触发**非流式补抽**（已验证把遵从率从 5/6 提到 6/6）
- 校验：时间不回退、AFF 0–100、单轮变化 ≤ 5

---

## 7. 开发里程碑

| 阶段 | 内容 | 产出 | 预估 |
|---|---|---|---|
| **M0** 数据层 ✅ | db.js + 迁移 + characters/chats/messages + FTS | 能建卡、存会话、检索（`tests/m0.mjs` 42 项） | 完成 |
| **M1** 卡系统 ✅ | card.js / png.js / charx.js + 导入导出 + 列表 UI | 导入一张 ST 卡能显示（`tests/m1.mjs` 71 项） | 完成 |
| **M2** 对话 MVP | 提示词管线 + provider + SSE + 消息落库 | 能聊，多角色可切换 | 1–2 次 |
| **M3** 状态栏 | state.js + 模板渲染 + 补抽 + 变量校验 | 迷雾山庄卡完全复刻 | 1 次 |
| **M4** 记忆 | 摘要压缩 + 分层记忆面板 | 长会话不崩 | 1 次 |
| **M5** 编辑器 | 角色卡 12 section 表单 + 世界设定 | 能在界面里建卡 | 2 次 |
| **M6** 打磨 | 检查器 / 快捷回复 / 多 provider / 移动端 | 可用 | 2 次 |

每个里程碑都要有可跑的验收脚本，不允许「写完没验证」。

---

## 8. 开发难点（按风险排序）

| # | 难点 | 风险 | 对策 |
|---|---|---|---|
| 1 | **提示词校准**：同一张卡在不同模型上表现差异大 | 高 | 建「回归集」：5 个固定输入 × 3 个模型比对风格；写作规则做成可替换 preset |
| 2 | **状态块遵从率** | 中 | 已验证 post-history + 补抽；再加 JSON Schema 校验，非法值丢弃而不是写坏 |
| 3 | **长会话记忆漂移** | 中 | 摘要 + 检索 + 锁定三层；100 轮后做人评回归 |
| 4 | **多角色声音混淆** | 中 | 每个 NPC 单独成段，不合并；用 mes_example 锁声音 |
| 5 | **token 估算不准** | 低 | 中文按 2.2 字符/token；用服务端 usage 回填校正系数 |
| 6 | **卡格式兼容** | 低 | 以 v3 为准；v2 有损转换（丢 assets 等）；用真实 ST 卡做导入测试 |
| 7 | **前端无框架的复杂度** | 中 | 视图层用「渲染函数 + 局部重绘」；状态集中在一个 store，避免事件总线 |
| 8 | **流式 + 落库一致性** | 中 | 先落 raw 再解析覆盖；中断时保留部分输出（misthill-local 已验证） |
| 9 | **中文 FTS** | 低 | 已实测逐字切分；写入 / 检索两侧必须一致 |

---

## 9. 验收方式

```bash
# 数据层
node spike/sqlite-fts.mjs      # 期望：两字词全部命中

# 卡容器
node spike/png-card.mjs        # 期望：读回一致 true

# 端到端
node .tools/smoke.mjs          # 期望：delta > 200 字，state 块存在，widget 无 {{

# 回归（M2 起）
node tests/regression.mjs      # 固定输入 × 固定卡，输出存快照对比
```

---

## 10. 明确不做

- 不做多用户 / 注册登录（本地单用户）
- 不做卡市场、分享链接、创作者分成
- 不做本地模型推理（内存不够）
- 不追原站视觉（只对齐信息架构）
- 不做内容分级开关
