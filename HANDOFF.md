# 交接 · 2026-11-14 深夜（M2 完成）

## 状态

M0 数据层 ✅ · M1 卡系统 ✅ · **M2 对话管线 ✅**。M3 状态栏未开始。

```
npm test            → M0 42 + M1 71 + M2 51，全绿
npm start           → http://127.0.0.1:8787   （真模型，需要 key）
npm run start:fake  → 同上，但用内置假模型，不需要 key
```

## 现在能干什么

- 导入卡（PNG / CHARX / JSON）→ 列表 / 详情 / 搜索 / 复制 / 删除 / 导出
- 每张卡建任意多个会话；对话页流式输出、可停止（停止后已生成部分入库）
- 模型设置页：Base URL / model / key / 温度 / 单轮上限 / 上下文预算 / 历史条数
- 「本轮提示词预算」面板：每段 token、留/丢原因、被裁掉的历史条数
- `POST /api/chats/:id/prompt` 可只组装不发送（检查器基础）

## 关键实现决定（别推翻）

1. **九段管线固定顺序**，裁剪只按优先级，历史是唯一允许部分保留的段（从最老开始丢）。
2. **`post_history` 独立**，默认作为最后一条 system 消息插在输入前（遵从率 83% vs 60%），
   不支持多 system 的接口用 `postHistoryPlacement:'inline'`。
3. **provider 只认事件契约**（delta / reasoning / usage / done），加厂商只写一个文件。
4. **设置放 `data/settings.json`**，环境变量优先（`CAVEDUCK_API_KEY` / `CAVEDUCK_BASE_URL` /
   `CAVEDUCK_MODEL` / `CAVEDUCK_PROVIDER`），key 对外只回显打码值。
5. **中断与出错都保留已生成部分**（`meta.aborted` / `meta.error`）。
6. **`fake` provider 是一等公民**，没 key 也能验收全部交互。

## 文件位置

```
src/core/{tokens,prompt}.js          估算 + 九段管线
src/providers/{openai,fake,index}.js 流式 provider 与注册表
src/service/{settings,chat}.js       设置 / 对话生命周期
src/server/app.js                    新增 /api/chats*、/api/settings、SSE
web/{index.html,app.js,style.css}    hash 路由 + 对话视图 + 设置弹窗
tests/m2.mjs                         51 项验收（含 SSE 与 HTTP）
docs/05-m2-report.md                 里程碑报告
docs/shots/m2-*.png                  浏览器实测截图
```

## 下一步：M3 状态栏

1. `src/core/state.js`：
   - 解析模型输出里的 ```` ```state ```` 块（JSON5 宽容一点，但只认 JSON）→ `{body, patch, raw}`；
   - 合并 `Object.assign(chat.state, patch)`，校验（时间不回退、AFF 0–100、单轮变化 ≤5），
     非法值丢弃而不是写坏；
   - widget 渲染：`template` + `labels`（模型不可覆写）+ `entries`，缺值填空串；
   - 生成 `stateProtocol` 文本（三件套说明 + 字段表），喂给 `prompt.buildPrompt` 的 `ctx.stateProtocol`。
2. `chat.send` 里：`raw` 存完整输出，`body` 存剥离状态块后的正文，`state_patch` 存增量，
   `chat.state_json` 累积合并。
3. 漏写补抽：流结束后若没解析到状态块，用 `complete()`（非流式）补一次，只取状态块。
4. 「迷雾山庄」卡（`dev/misthill-local/data/card/card.v3.json` + `widget_meta.json`）做端到端验收：
   正文无残留 `{{}}`、状态字段齐、下一轮提示词里带上了状态协议。

参考实现（已验证）：`C:\Users\whp18\dev\misthill-local\src\prompt.js`（状态块解析 + 模板渲染）。
