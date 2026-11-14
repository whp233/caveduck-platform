# M3 里程碑报告：状态栏

> 2026-11-15 凌晨。M2 之后接着做 M3，验收脚本 `tests/m3.mjs`（38 项）。
> 一句话：**卡的 widget 已经真的动起来了** —— 模型每轮吐一个 ```` ```state ```` 块，
> 服务端剥出来、校验、合并进会话状态，前端按作者模板渲染；漏写会自动补抽。

---

## 1. 交付

| 层 | 文件 | 职责 |
|---|---|---|
| core | `state.js` | `widgetSpec` / `splitState` / `mergeState` / `renderWidget` / `buildStateProtocol` / `buildExtractMessages` / `parseExtractResult` / `stateSummary` |
| service | `chat.js` | 协议注入、输出剥离、漏写补抽、状态合并、`state` 事件、详情带 widget |
| providers | `fake.js` | 假模型也会「遵守协议」吐状态块（按上一轮状态 +5 分钟 / AFF +2），所以无 key 也能验收整条链路 |
| server | `app.js` | 会话详情带 `widget` 与 `stateSummary`；SSE 增加 `state` 事件 |
| web | `app.js` `index.html` `style.css` | 状态栏面板（作者 HTML + 变量替换 + 转义）、随 `state` 事件重绘 |

## 2. 三件套怎么落地

```
卡里的 extensions.widget
  ├─ template     作者写的 HTML，模型碰不到
  ├─ labels       txt_* 的文案，只有作者能改
  └─ state_vars   模型每轮只能填这些
```

- **协议**：`buildStateProtocol()` 生成 post-history 文本（字段表 + 当前状态 + 规则），
  由 M2 的管线放到最后一条 system 位置。
- **解析**：`splitState()` 支持 ```` ```state ````、```` ```json ````、无语言标记的块、多个块合并、
  未闭合（输出被截断）的块补齐括号后重试；剥完的正文才会入库。
- **校验**：字段表外的键丢、`txt_*` 丢、`AFF_*`/`REL_*` 夹到 0–100 且单轮 ±5、
  `TIME` 不能回退（换天看 DATE）、超长字符串截断、对象/数组/null 全丢。每条丢弃都写进 `dropped`。
- **合并**：`Object.assign` 只覆盖本轮给过的字段；`message.state_patch_json` 存增量，
  `chat.state_json` 存累积值 —— 出问题能回放哪一轮改了什么。
- **补抽**：流结束后没解析到状态块 → `provider.complete()` 走一次非流式，只让模型吐 JSON；
  结果同样过校验，`meta.stateExtracted = true`。
- **渲染**：`renderWidget()` 替换 `{{VAR}}`，`txt_*` 只认 labels，变量值一律 HTML 转义
  （模型往字段里塞 `<img onerror=…>` 会被转义，测试有覆盖）。

## 3. 验收证据

```
npm test   → M0 42 + M1 71 + M2 51 + M3 38，共 202 项，全绿
```

M3 覆盖：widget 规格提取（含 `enabled:false`、缺 `state_vars` 退回 `entry_names`）；
解析（标准块 / json 块 / 无标记 / 多块 / 非法 JSON / 截断补齐 / 无块）；合并校验（黑名单、
txt_ 保护、AFF 夹值与 ±5、TIME 回退、换天、数值字符串、超长截断、null/对象/空串）；
渲染与转义、标签不可覆写、协议文本、补抽提示词与解析；对话服务端到端（状态与正文分开存、
第二轮带状态进协议、漏写补抽、补抽失败不写坏、无 widget 的卡不发协议）；HTTP 层
（详情带 widget、SSE 有 `state` 事件、正文无残留）。

真实卡端到端（迷雾山庄，widget 模板 5KB+）：两轮对话后状态栏 TIME `20:05 → 20:10`、
备忘录文字正确显示、页面零 console 错误。截图 `docs/shots/m3-chat.png`、`m3-state.png`。

## 4. 关键取舍

1. **模板归作者，值归模型**：模型改 `txt_*` 直接丢；模板本身是卡里的 HTML，本地可信，
   插入值一律转义。这样作者能做出真正的「状态栏 UI」，而不只是一段 JSON。
2. **校验宁可丢不可写坏**：时间回退、越界好感度这类，丢掉并记 warning，比让界面显示
   一个错误状态强；好感度超步长是「夹到 ±5」而不是丢，因为方向是对的。
3. **补抽只花 400 token**：只在漏写时触发，且只要求 JSON，不影响正文生成。
4. **状态与正文分开存**：`raw` 保留原样（便于 debug 与重放），`body` 已剥离（进历史、进检索）。
5. **解析器容忍截断**：流式被中止时状态块经常少半个括号，补齐后能救回来就救。

## 5. 已知缺口

- 状态栏的「手动改值」没有 UI（原站可以改 MEMO）；数据层支持，缺入口 → M5 编辑器一起做。
- 表情图 / 立绘切换没做（`assets` 已在卡里，运行时没消费）→ P2。
- 记忆压缩（摘要）仍未接，长会话到 24 条历史后只靠预算裁剪 → M4。
- 多 provider 原生接口（Anthropic / Gemini）→ M6。
- 群聊（多角色同场）→ P2。
