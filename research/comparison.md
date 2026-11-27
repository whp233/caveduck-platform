# 三家对照与本地版差距清单

> 汇总：`research/eden-chat.md` · `research/caveduck.md` · `research/dzmm.md`
> 日期：2026-11-27。Eden 实证来自前端 bundle（段名/开关/端点级）；dzmm 来自授权渗透报告；caveduck 来自公开 API 实测。

## 1. 提示词系统对照

| 功能层 | 本地（九段管线） | Caveduck | Eden | DZMM |
|---|---|---|---|---|
| 段结构 | 固定顺序 9 段 | 服务端拼装（字段可见：bias/impersonation/relay 旋钮） | **12 段名实证**：systemInstruction→scenarioSettings→characterDetail→lorebook→userNotes→persona→conversationHistory→longTermMemory→antiImpersonation→guidance→jsxComponents→slashCommand | 5 层：审核门→组卡→站点注入层→chunkedHistory→SSE |
| 状态协议位置 | post-history 独立 system（83% 遵从） | widget_data + 模板替换 | jsxComponents（细节未取得）+ 상태창 别名触发 | 未见状态栏层 |
| 世界书 | character_book（数据在，缺编辑 UI） | world_scenario 独立实体 | lorebook 段 + **lorebook-tail 缓存锚点策略** | 无世界书（靠卡正文粒度） |
| 用户钉住笔记 | locked_note/fact/character_state | — | userNotes 段（同源概念） | — |
| 长期记忆 | summary 滚动 + FTS 检索 | 200–400 字滚动摘要 | longTermMemory 段 + ltmTokens 计量 | chunkedHistory（内容未读到） |
| 反冒充 | 缺 | user_impersonation_level | antiImpersonationEnabled（默认开） | — |
| 段级 token 报告 | 提示词检查器（估算级） | — | **component_token_breakdown**（服务端回填，ready/partial/failed） | assemblyMode（未跑通） |
| 缓存优化 | 无 | — | v1/v1.5 版本矩阵：history-window-anchor4/6 + lorebook-tail | — |

## 2. 卡提取通道对照（需求 1）

| 平台 | 通道 | 状态 | 拿到的东西 |
|---|---|---|---|
| Caveduck | `GET /api/character/<uuid>` 公开无鉴权 + `GET /api/chat/debug/<uuid>` 登录态 | ✅ 已实测 200 | 公开卡 12 段 `details` + `prologues` + widget；个人会话额外可通过 `chat/debug` 直取组装后的 `world_scenario / char_persona / secrets / rag.examples` |
| DZMM | assistant-prefill 续写（绕审核门） | ✅ 已验证（finding 112） | **分层设定文档原文**（含同卡第二 NPC 逐字台词） |
| Eden | `/api/user/chat-history` + `/api/conversations/<id>` + `/api/messages` + `/api/works/<uuid>/jsx-components` | ✅ 200 已取样 | `chatHistory[]`、`conversations` 完整设置与记忆阈值、`character_counts_breakdown`、编译后 JSX 状态组件（`/api/chat-stream` 仅受测试号余额 `30 < 41.77` 阻断） |
| 通用 | 聊天记录归纳反推 | 待实现（M8） | 12 段卡 + 状态轨迹（兜底通道，任何平台可用） |

**结论**：反推卡走**三通道优先级**——公开 API 直拉 > prefill 续写 > 聊天记录归纳。归纳法只在无 API 的平台/自建角色上用。

## 3. 本地版差距清单（合并 HANDOFF 下一步 + 本轮调研新证）

### P0（需求 1 主线）
1. **卡归纳器 derive**：canonical 中间格式 + 三通道 adapter + LLM 提取 + 证据报告（见 docs/13 计划）
2. **dzmm 分层设定文档 preset**：段名照抄（身份标签/前世背景/外貌特征/性格核心/社交模式/内心世界/行为习惯/记忆锚点/当前处境/特殊状态），写卡向导与 derive 共用

### P1（体验对齐）
3. **三个会话级旋钮**：positive_bias / impersonation（含 eden antiImpersonation 默认文案）/ context_relay —— 全部进 writing_rules 或 post_history 段
4. **分支对话**：eden `/api/messages/versions` 证明产品级可行；本地做 message_variant 版本表（HANDOFF 下一步#1）
5. **多开场白管理**：caveduck `prologues`（HANDOFF 下一步#2）
6. **世界书编辑 UI + lorebook 位置实验**：段位置（历史前 vs 尾）做成管线开关，对齐 eden cache 策略
7. **段级 token 报告**：服务端 usage 按段回填，提示词检查器升级为实测级

### P2（有余力）
8. 流断线续传（eden resume/ack/active 三件套）
9. 骰子 roll（caveduck has_dice）、表情图（num_expressions）
10. 双模型并行对比（caveduck variant-stream）

## 4. 提示词段映射表（本地九段 ↔ eden 12 段 ↔ dzmm 10 段卡）

| eden 段 | 本地段 | dzmm 卡段（写卡模板用） |
|---|---|---|
| systemInstruction | [0] system_base | — |
| scenarioSettings | [2] world | 当前处境 / 特殊状态 |
| characterDetail | [3] character | 身份标签 / 前世背景 / 现世身份 / 外貌特征 |
| lorebook | [2] world（lorebookHits） | —（dzmm 无） |
| userNotes | [5] memory.locked | — |
| persona | [4] persona | — |
| conversationHistory | [7] history | — |
| longTermMemory | [5] memory.summary | — |
| antiImpersonation | [8] post_history 补一段 | — |
| guidance | [1] writing_rules | 性格核心 / 社交模式 / 内心世界 / 行为习惯 / 记忆锚点 |
| jsxComponents | [8] 状态协议 | — |
| slashCommand | 快捷回复库（[?] 输入侧） | — |
