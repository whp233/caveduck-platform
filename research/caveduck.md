# Caveduck 复核报告

> 2026-11-27 复核 `GET https://caveduck.io/api/character/<uuid>`：**HTTP 200，仍公开无鉴权**。
> 样例 uuid `04e63679-af0a-4960-b652-5ae4b0be1361`（迷雾山庄），带 `Accept-Language: zh-CN`。
> 既有结论（misthill-local 2026-11 实测）全部仍有效。

## 1. 角色接口字段全表（本轮实测顶层字段）

```
visibility · name · details · details_translated · default_llm_model_id
· uuid · public_at · updated_at · is_nsfw · is_admin_nsfw · show_owner
· is_block · like_count · comment_count · country_code
· is_original · original_registered_at · is_ai_generated · is_admin_ai_generated
· is_draft · marketing_consent · hide_comments · audience · audience_locked
· audience_revision · creator · creator_profile_picture · creator_uuid
· is_official_creator · num_expressions        ← 表情图数量
· extras · world_scenario_uuid                  ← 世界场景关联（独立实体）
· tags · messages · chats · image · image_media · icon
· is_minor · is_owner
· prologues                                     ← 多开场白数组 ⭐
· is_chat_shareable · has_creator_widget        ← 状态栏 ⭐
· has_dice                                      ← 骰子 roll ⭐
· contest_edit_lock
```

翻译协商：`Accept-Language: zh-CN` → `details_translated['zh-hans']`。

## 2. 卡结构（misthill-local 实测沿用）

- `details` 内为原站 12 段编辑器的分节正文；本地平台 `extensions.caveduck.sections` 同构
- 聊天端点：`https://chat.caveduck.io/api/chat/open-stream`（SSE，`credentials: include`，登录态）
  字段：`chat_session_uuid / query / model / lang_llm_in / lang_llm_out /
  positive_bias_level / user_impersonation_level / context_relay_mode /
  continue_generating / reroll_*`
  另有 `variant-stream`（双模型并行对比）
- 状态栏：模型输出里的 `widget_data` JSON + 作者模板 `{{VAR}}` 替换
  （样例：9213 字符模板 / 34 占位符 / 22 状态变量 DATE/TIME/SCH1-6/MEMO/MEMO_A/REL_x/EM_x/AFF_x；
  `txt_*` 标签取 `creator_widget_labels`，模型不可改）
- 校验基线（实测遵从率）：协议放 **post-history** 83% vs system 中段 60%；漏写非流式补抽后 6/6
- 记忆压缩：超窗压 200–400 字前情提要滚动累积，保留最近 8 条原文

## 3. 本轮新确认的特性与实时接口（2026-11-28 01:30 补全）

### 3.1 `chat.caveduck.io` 实测接口与客户端契约（bundle `2r7qdlx56u749.js` / `2tniywvt-itgd.js` + 登录态实测）

| 端点 | 方法 / 实测状态 | 返回 / 契约细节 |
|---|---|---|
| `/api/chat/debug/<chat_session_uuid>` | `GET` → **HTTP 200**（非管理员可读 ⭐） | 直接返回 `{ rag: { lores, examples }, prompts: { world_scenario, char_persona, secrets, user_note } }` |
| `/api/chat/recent-chats` | `GET` → **HTTP 200** | `{ total, page, items[] }`（含 `character_uuid`, `chat_session_uuid`, `name`, `query`, `answer`, `has_creator_widget`） |
| `/api/chat/chat-session/<uuid>` | `GET` → **HTTP 200** | `prologue_id`、`params.{asker_name,asker_desc,selected_lang}`、`extra_info.model_settings.{selected_model,context_relay_mode}`、`fixed_expression_path`、`enable_character_state_in_prompt` |
| `/api/chat/full-prompt/<uuid>` | `GET` → `403 PERMISSION_DENIED` | `"admin only"` |
| `/api/chat/writing-guide/<uuid>` | `GET` → `403 PERMISSION_DENIED` | `"writing guide permission required"`（另有 `PUT .../draft` 存草稿） |
| `/api/chat/session-settings` | `PUT` | `{ chat_session_uuid, show_auto_summary_facts, enable_memory_in_prompt, enable_character_state_in_prompt, output_length_settings, selected_model, context_relay_mode }` |
| `/api/chat/open-stream` | `POST`（SSE） | `query` 必须为对象 `{"text": "..."}`；默认值：`positive_bias_level: "default"`、`user_impersonation_level: "moderate"`、`context_relay_mode: "off"|"auto"`、`include_facts: true`；缺合法原始模型映射时报 `400 originModelId is required` |
| `/api/chat/variant-stream` | `POST` | 双模型并行对比流 |
| `/api/chat/stream-resume-checkpoint` | `GET` | 按 `?client_request_id=...` 断点续传（配合请求体 `stream_resume_checkpoints: true`） |

### 3.2 特性对照（对应本地版差距）

| 字段 | 含义 | 本地版状态 |
|---|---|---|
| `prologues` | 多开场白 | 缺（HANDOFF 下一步#2） |
| `has_dice` | 骰子/roll 玩法 | 缺 |
| `num_expressions` | 表情图切换 | 缺（HANDOFF P2 表情图） |
| `world_scenario_uuid` | 世界独立实体挂多卡 | 数据模型已有 `world` 表，缺 UI |
| `positive_bias_level` | 正面偏置档位（默认 `"default"`） | 缺（做成会话级旋钮） |
| `user_impersonation_level` | 用户扮演深度（默认 `"moderate"`） | 缺（= eden antiImpersonation 同源） |
| `context_relay_mode` | 上下文转述方式（`"off"`/`"auto"`） | 缺 |
| `variant-stream` | 双模型并行对比 | 缺（本地 reroll 是覆盖式） |

## 4. 提卡通道（需求 1）

- **公开卡直拉**：`GET https://caveduck.io/api/character/<uuid>` 公开无鉴权 200，原站角色卡 `details`（12 段正文）+ `prologues` + widget 模板直接可读，**无需反推**。
- **个人历史会话直提（新实证 ⭐）**：凭登录 Cookie 调 `chat/recent-chats` → `chat/chat-session/<uuid>` → `chat/debug/<chat_session_uuid>`（非管理员 200），可直接取回服务端组装后的 `prompts.world_scenario`、`prompts.char_persona`、`prompts.secrets`、`prompts.user_note` 与 `rag.examples`。
- **聊天记录归纳（兜底）**：仅用于无法访问源卡或跨平台自建会话的聊天记录导出。
