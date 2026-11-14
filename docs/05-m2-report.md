# M2 里程碑报告：对话管线

> 2026-11-14 深夜。M1 之后接着做 M2，验收脚本 `tests/m2.mjs`（51 项）。
> 一句话：**已经能对着导入的卡聊起来了**，流式、中断、落库、预算裁剪都跑通，但还没有状态栏（M3）。

---

## 1. 交付

| 层 | 文件 | 职责 |
|---|---|---|
| core | `tokens.js` | 中文 1.5 字/token、ASCII 4 字符/token 的分段估算；`truncateToTokens`；`calibrate` 用服务端 usage 反推系数 |
| core | `prompt.js` | 九段管线（system_base → input），固定顺序 + 优先级裁剪 + 预算报告 |
| providers | `openai.js` | OpenAI 兼容流式（DeepSeek / OpenRouter / 本地），SSE 解析、`[DONE]`、usage、reasoning、错误映射 |
| providers | `fake.js` | 本地假模型：不需要 key，验证界面 / 流式 / 落库用 |
| providers | `index.js` | provider 注册表（`stream` / `complete` / `listProviders`） |
| service | `settings.js` | `data/settings.json` + 环境变量覆盖 + 原子写 + key 打码 |
| service | `chat.js` | 会话 CRUD、提示词组装、流式生成、落库、中断与出错语义 |
| server | `app.js` | 新增 `/api/chats*`、`/api/settings`、SSE 推送 |
| web | `index.html` `app.js` `style.css` | hash 路由、对话视图、流式气泡、停止按钮、模型设置、提示词预算面板 |

代码量：`src/` + `web/` 约 4000 行，`tests/` 约 1600 行，仍然零 npm 依赖。

## 2. 提示词管线怎么裁

九个段的优先级（高 → 低）：

```
input 100 > post_history 95 > system_base 90 > character 85 > history 80
      > persona 70 > memory 65 > world 60 > retrieval 55 > writing_rules 50
```

算法：先扣掉三个必留段（输入、状态协议、系统基底），然后按优先级从高到低尝试放入，
放不下就整段丢；**历史是唯一的例外** —— 从最新往回取，装不下就停，所以被裁掉的永远是
最老的那几条，保留的是连续近期上下文。报告里每段都有 `kept / reason / tokens`，
前端「本轮提示词预算」直接显示，`POST /api/chats/:id/prompt` 可以只组装不发送。

实测一轮（迷雾山庄，3573 字卡）：预算 12000，估算 1702，其中角色卡 1522 —— 卡本身吃掉了大头，
这也是为什么后面必须把「记忆」做成检索而不是全塞。

## 3. 事件契约（SSE）

```
event: user      { message }        已落的用户消息
event: prompt    { report }         预算报告（检查器用）
event: delta     { text }           正文增量
event: reasoning { text }           推理增量（R1 类模型）
event: usage     { usage }          服务端用量
event: message   { message, aborted } 落库的助手消息
event: error     { message }        出错（已生成部分已入库）
event: done      { aborted, usage }
```

浏览器端不用 EventSource（它不支持 POST），是 `fetch` + `ReadableStream` 自己切 `\n\n`。

**中断语义**：前端点「停止」或关页面 → `AbortController` → 服务端 `req.on('close')` 触发 abort →
provider 抛 `AbortError` → 已生成的部分照样入库（`meta.aborted = true`）。宁可留半句，也不要留空。

## 4. 验收证据

```
npm test   → M0 42 + M1 71 + M2 51，全绿
```

M2 覆盖：中文/英文/混合 token 估算、截断、calibration；九段顺序与内容；预算裁剪（丢低优先级、
历史从老到新裁、必留段不可丢、预算装不下输入时明确报错）；SSE 跨块切分、usage、reasoning、
`[DONE]`、HTTP 错误、无 `body`、非流式 `complete`；设置读写与夹值、环境变量覆盖、key 打码；
会话 CRUD；两轮对话把上一轮带进历史；中断保留半截；provider 报错保留已生成部分；
HTTP 层 SSE 事件与落库正文一致；CHAT PATCH/DELETE/404/空消息 400。

浏览器实测（Edge headless，1280×860 与 390×780，零 console 错误）：
`docs/shots/m2-drawer.png`、`m2-chat.png`、`m2-prompt.png`、`m2-mobile.png`。

## 5. 关键取舍

1. **`post_history` 单独建模**，不并进 system：实测「状态协议放历史末尾」遵从率 83%，
   放 system 中段只有 60%。目前把它作为**最后一条 system 消息**插在输入前；
   给不支持多 system 的接口留了 `postHistoryPlacement:'inline'`（并进最后一条 user 消息）。
2. **provider 只认事件契约**，不认厂商。业务层不认识 DeepSeek / Anthropic，加一家只写一个文件。
3. **设置放文件不放库**：能手改、能备份、被 `.gitignore` 挡住；环境变量优先级最高，
   临时换 key / 换模型不用动文件。
4. **`fake` provider 是一等公民**：没 key 也能把界面、流式、中断、落库跑通，测试也拿它当夹具。
5. **先落用户消息再生成**：生成失败时用户那条也在，不会出现「发了但没记录」。

## 6. 已知缺口

- **状态栏还没有**：`post_history` 段现在是空的（`stateProtocol` 默认空串），`message.raw` 尚未剥离
  ```` ```state ```` 块 → M3。
- 记忆压缩（滚动摘要）没接：`memory.summary` 只在表里有位置，没有压缩器 → M4。
- reroll / 续写 / 编辑历史后重生成：没做 → P1。
- prompt 检查器只有「预算表」，没有逐段全文视图（`withText` 参数已留）。
- 多 provider（Anthropic / Gemini 原生）没做 → M6。
- 群聊、表情图、导演层：没做 → P2。
