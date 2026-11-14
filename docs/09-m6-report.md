# M6 打磨：重生成 / 续写 / 编辑历史 / 提示词全文检查器

> 2026-11-15。`tests/m6.mjs` 19 项。目标是把「只能往后聊」变成「能改、能重来、能看」。

---

## 1. 新增能力

| 能力 | 入口 | 语义 |
|---|---|---|
| 重生成 | 助手消息下「重生成」/ `POST /api/chats/:id/regenerate` | 删掉这条助手消息及其后的一切，用**同一条用户输入**重写。不新增用户消息。 |
| 从这条重来 | 用户消息下「从这重来」/ 同上带 `messageId` | 删掉这条之后的全部消息，重写这一轮。 |
| 续写 | 最后一条助手消息下「续写」/ `POST /api/chats/:id/continue` | 以这条消息**当 prefill** 让模型接着写，增量拼进同一条消息（不新增）。 |
| 编辑 | 用户/助手消息下「编辑」/ `PATCH /api/chats/:id/messages/:mid` | 原地改正文，FTS 索引同步更新；改用户消息后可选「从这重来」。 |
| 删除 | `DELETE /api/chats/:id/messages/:mid` | 删一条（后面的不动），状态按剩余消息重放。 |
| 提示词全文 | 「本轮提示词预算」旁的「看全文」/ `POST /api/chats/:id/prompt?text=1` | 逐段原文 + 最终 messages，含被预算丢掉的段（标 ✘）。 |

## 2. 三个必须处理干净的副作用

1. **状态回滚**：删掉一轮后，`chat.state_json` 不能还留着那一轮的好感度。
   做法是把剩余消息的 `state_patch_json` 按顺序重放一遍（`_afterRollback`），而不是「减回去」。
2. **压缩进度**：`compacted_through_id` 可能指向已删的消息。回滚后夹到现存最大 id，
   否则下次压缩会「从中间开始」，摘要缺一段。
3. **续写的协议位置**：状态协议要排在历史**末尾**才有效，但它会破坏 assistant prefill。
   续写时不注入协议（`skipStateProtocol`）；模型若仍吐状态块，照常解析合并。

## 3. 实现要点

- `send / regenerate / continue` 共用 `_streamAssistant()`：流式 → 剥 ```` ```state ```` → 校验合并 →
  落库（新消息或拼进 `appendTo` 指定的那条）。三条路径的行为差异只剩「谁来当输入」。
- `prepare()` 增加三个开关：`historyBefore`（重生成时把这一轮的用户话排除出历史）、
  `allowEmptyInput`（续写）、`skipStateProtocol`。
- `buildPrompt()` 允许空输入（续写），空输入时 messages 以历史中的 assistant 消息结尾，
  正好构成 prefill；`postHistoryPlacement:'inline'` 也顺手修成「没有输入就不拼」。
- 前端把 SSE 解析抽成 `streamRequest(path, body, onEvent)`，三种动作共用；
  动作完成后统一 `refreshChat()` 以服务端为准重建 DOM，避免手写增量补丁。
- 动作按钮走 `.msg-actions`，只在 hover / focus-within 时出现（触控设备常显），
  不抢正文注意力。

## 5. 多 provider（同一套事件契约）

| provider | 文件 | 适配要点 |
|---|---|---|
| OpenAI 兼容 | `providers/openai.js` | DeepSeek / OpenRouter / 本地 vLLM / llama.cpp |
| Anthropic | `providers/anthropic.js` | system 合并到顶层（只认一条）；相邻同角色合并成交替；`x-api-key` + `anthropic-version`；`content_block_delta` / `message_delta` → delta / usage |
| Gemini | `providers/gemini.js` | `assistant → model`；system 走 `systemInstruction`；`streamGenerateContent?alt=sse`；片段拼 delta、`usageMetadata` 转 usage |
| fake | `providers/fake.js` | 无需 key，连状态块都照协议吐，用于界面验收与测试夹具 |

注册表 `providers/index.js` 里每家都声明 `needsKey / defaultBaseUrl / defaultModel`，
设置页的「接口」下拉直接从 `GET /api/settings` 的 `providers` 取；切换时把还停留在默认值的
Base URL / 模型换成该家的默认值（用户手填过的不动）。

验收：`tests/providers.mjs` 14 项 —— 两个适配器的消息/角色/system 映射、SSE 事件映射、
请求头与查询参数、错误对象、非流式 complete、注册表完整性。全部用假 fetch 回放，不需要真 key。

## 6. 验收（累计）

```
npm test  → M0 42 + M1 71 + M2 51 + M3 38 + M4 43 + M6 19 + provider 14 = 278 项全绿
```

M6 覆盖：重生成最后一条 / 指定中间那条（连带删除后续）/ 无助手消息 400 / 对用户消息 400 /
状态回滚 / 续写拼接与 prefill 位置 / 续写不注入协议 / 编辑与 FTS 重建 / 空正文拒绝 / 删除 /
HTTP 四个新接口 / 提示词全文带 segment.text。

浏览器实测（Edge headless，`m6-ui`）：发送 2 条 → 重生成仍 2 条 → 续写后正文变长仍 2 条 →
编辑用户话并自动确认重来 → 提示词全文 8688 字含角色卡 → 零 console 报错。
截图 `docs/shots/m6-chat.png`、`m6-prompt.png`。

## 7. 还没做

- **M5 卡编辑器**（12 段表单）—— 目前只能导入和改 JSON 段落。
- 分支对话（同一轮留多个版本对比）。
- 群聊（多角色同场）、表情图 / 立绘、导演层、TTS。
- 分支对话（同一轮留多个版本对比）—— 现在重生成会直接覆盖。
