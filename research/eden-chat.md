# Eden Chat 逆向调研

> 证据来源：`research/eden_raw/`（2026-11-27 抓取，前端 bundle + RSC flight）
> 域名确认：`https://eden-chat.com`，产品名 **EdenChat**（`og:site_name`），作品页 `https://eden-chat.com/works/<uuid>`
> 抓取样例：works/1a68326d-…《有一天我的女兒們找上門了》
> 韩国系产品（GIFTISHOW 礼品卡支付、韩文 UI 别名、韩文纠错开关）。
> 置信度：bundle 内直接字面量 = **实测**；推断项单独标注。

## 1. 提示词系统（最核心发现）

### 1.1 段名清单（chunk 20803 / 模块 59521，v1 契约）

```
systemInstruction      系统基底
scenarioSettings       场景设置
characterDetail        角色细节
lorebook               世界书
userNotes              用户笔记（钉住/事实类）
persona                玩家人设
conversationHistory    会话历史
longTermMemory         长期记忆
antiImpersonation      反冒充（防模型扮演用户，对应 caveduck 的 user_impersonation_level）
guidance               指导/写作规则
jsxComponents          JSX 组件输出（结构化 UI 卡片，细节未取得）
slashCommand           斜杠命令注入
```

**段顺序就是数组顺序**——固定拼装序列，与本地平台九段管线同构。

### 1.2 prompt cache 版本策略（chunk 89935，实测字面量）

```
v1-cache · v1-cache-history-tail · v1-cache-history-control
· v1-cache-history-window-control
· v1-cache-history-window-anchor4 / anchor6
· v1-cache-history-window-anchor4-lorebook-tail / anchor6-lorebook-tail
· v1.5-core-cache · v1.5-full-cache
```

**解读**：eden 对 Anthropic/OpenAI prompt cache 做了位置级优化——历史窗口锚点（anchor4/anchor6 = 历史前插 4/6 条锚消息）+ 世界书挪到历史尾部（lorebook-tail）。版本名直接暴露了实验矩阵：他们在试「世界书放尾部 vs 放前部」的缓存命中差异。

### 1.3 运行时开关（chunk 20803，实测字段）

```js
{
  antiImpersonationEnabled: true,        // 反冒充，默认开
  deepseekThinkingMode: "off",           // deepseek 思考模式
  allowBlankSend: <localStorage>,        // 允许空消息发送
  shortResponseRefundEnabled: false,     // 短回复退款（计费特色）
  koreanCorrectionEnabled: false,        // 韩文纠错
  koreanCorrectionConfig: null,
}
```

### 1.4 token 组件分解（提示词检查器级）

- `component_token_breakdown`：**段级 token 用量分解**，服务端返回
- `ltmTokens`（longTermMemory 段 token）、`memory_char_count`
- 统计对象结构：`{version: 1, status: ready|partial|failed, method: "openai_input_tokens", model: …}`
- 调试参数 `?chatManagerDebugOnly=true`（URLSearchParams 实测）

## 2. API 端点全表（bundle 字面量）

### 聊天链路（chunk 20803）
| 端点 | 用途 |
|---|---|
| `POST /api/chat-stream` | SSE 主端点 |
| `/api/chat-stream/resume` + `/ack` | **断线续传**（流中断后从游标恢复） |
| `/api/chat-stream/active` | 活跃流查询（重连判定） |
| `/api/messages`、`/api/messages/bulk`、`/api/messages/by-id/` | 消息 CRUD |
| `/api/messages/versions` | **消息版本表** ⇒ eden 有分支/多版本消息 |

### 作品与角色（chunk 5462）
| 端点 | 用途 |
|---|---|
| `/api/works/` | 作品（eden 把角色卡叫 **works**） |
| `/api/conversations/`、`/api/conversations/message-counts` | 会话 |
| `/api/create-conversation/user/` | 开局 |
| `/api/user/chat-history` | **用户聊天记录**（返回 `chatHistory[]`：`work_id / character_id / conversationId`）——需求「聊天记录反推卡」的 eden 数据源（需登录态） |
| `/api/user/liked-works/`、`/api/user/bookmarked-works/` | 收藏/点赞 |

### 账户/支付（选摘）
`/api/auth/tokens` · `/api/user/me` · `/api/user/balance` · `/api/user/adult-self-declaration`（成人自证） · `/api/payment/create-checkout` · `/api/nice-v2/init|result`（NICE 韩国实名认证） · GIFTISHOW 礼品卡

## 3. 快捷命令别名体系（chunk 20803，实测）

```js
{ canonical: "status",  aliases: ["상태창", "status"] },      // 状态栏
{ canonical: "character", aliases: ["캐릭터", "character"] }
// 同表还有 quickcommands（빠른명령/快捷命令）
```

用户输入别名词即可触发功能（状态栏唤起等）——本地平台「快捷回复库」的对应物，但走别名路由而不是 `/`。

## 4. 技术栈

Next.js（App Router，RSC flight）· PWA（InstallPrompt / telemetry beacon）· OneSignal 推送 · Supabase（5462 chunk 配置）· Socket.io（chunk 提及）· 客户端 i18n（中/韩/英，`i18n2.json` 等）

## 5. 鉴权补测与离线契约收口（2026-11-28 01:20–01:36 实测）

| 项 | 状态 | 实测结论与关键结构 |
|---|---|---|
| `G1` 提示词拼装 | ✅ 确证 | 服务端拼装，前端无 `systemInstruction` 模板原文；登录态下客户端仅传会话配置与输入 |
| `G2` `jsxComponents` | ✅ 实测 | `GET /api/works/<uuid>/jsx-components` 匿名 200，返回创作者编译后 React/JSX 组件源码（对应本地状态栏 UI） |
| `G3`/`G6` 作品与世界书 | ✅ 边界闭合 | `/api/works/<uuid>` 公开 200 但 `lorebook` 置空；`/api/works/<uuid>/lorebooks` 401；离线逆向 User Notes/Lorebook 契约：`/api/user/note-groups`（排序/CRUD）、`workId===null` 为全局通用、`triggerMode: "always"\|"keyword"`（最多 30 关键词）、`applyAll` |
| `G5` 会话与聊天记录 | ✅ 200 实测 | `/api/user/chat-history`（200 `chatHistory[]`）、`/api/conversations/<id>`（200，暴露 `selected_model`、`output_length`、`thinking_budget`、`thinking_tokens_by_model`、`guidance_by_model`、`writing_style`、`anti_impersonation_enabled`、`deepseek_thinking_mode`、`memory_interval_turns: 5`、`memory_chars_per_turn: 25`、`memory_max_length: 1000000`、`conv_history_cache_boundary`、`ltm_cache_boundary`、`short_response_refund_enabled`） |
| `G7` token 与字符统计 | ✅ 200 实测 | `/api/messages` 返回每条回复 `character_counts_breakdown`（如 `systemInstruction: 12789, baseContext: 7906, scenarioSettings: 5613, conversationHistory: 1667`, `prompt_version_id: "v1-cache"`）+ `component_token_breakdown` 结构（部分直聊旧样为 `null`）+ `/api/count-tokens` oracle |
| `G4` `POST /api/chat-stream` | ⚠️ 余额阻断 | 请求直达服务端计费校验，因测试号余额 `30 < 41.77` 返回 `insufficient_balance`，客户端逆向层面已无未解字段 |

## 6. 本地复刻建议（按实现难度）

1. **段级 token 报告**（component_token_breakdown 同款）：本地提示词检查器已接近，补段级 usage 回填即可。
2. **消息版本表**：HANDOFF 下一步#1（分支对话）正好对上，eden 证明产品级可行（`/api/messages/versions`）。
3. **流断线续传**（resume/ack/active 三件套）：本地 SSE 中断只保半截消息；补一个服务端事件日志 + 游标。
4. **lorebook-tail 段位置实验**：本地管线已支持段顺序，把世界书块在「历史前」与「历史尾」两种位置做成可切实验项，配合 provider 的 cache_control，对齐 eden 的 v1.5 策略。
5. **antiImpersonation 开关**：写死为 post_history 里的固定协议句 + 会话级开关（与 caveduck `user_impersonation_level` 同一根需求）。
