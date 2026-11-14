# 交接 · 2026-11-15 凌晨（M3 完成）

## 状态

M0 数据层 ✅ · M1 卡系统 ✅ · M2 对话管线 ✅ · **M3 状态栏 ✅**。M4 记忆压缩未开始。

```
npm test            → 202 项全绿（42 + 71 + 51 + 38）
npm start           → http://127.0.0.1:8787（真模型，需要 key）
npm run start:fake  → 同上，内置假模型：也会照协议吐状态块，无需 key
```

## 现在能干什么

- 导入卡 → 卡库 → 建会话 → 流式对话（可停止，半截也入库）
- **状态栏**：卡里的 `extensions.widget`（模板 + labels + state_vars）真正跑起来；
  模型每轮吐 `` ```state `` 块，服务端剥离/校验/合并，前端按作者模板渲染；
  漏写时自动非流式补抽；非法值丢弃并记 warning
- 提示词预算面板（每段 token / 留丢原因 / 历史保留条数）
- 模型设置页 + 环境变量覆盖

## 关键实现决定（别推翻）

1. **模板归作者、值归模型**：`txt_*` 模型改了直接丢；插入值一律 HTML 转义。
2. **校验宁可丢不可写坏**：时间回退/txt_/非法类型丢；好感度越界夹 0–100，单轮超 ±5 夹到 ±5。
3. **`raw` 与 `body` 分开存**：raw 原样（debug/重放），body 已剥离（进历史、进检索、进 FTS）。
4. **补抽只在漏写时触发**，非流式、要求纯 JSON、400 token 上限。
5. **解析器容忍截断**：中止时少半个括号能补齐救回来。
6. 状态增量在 `message.state_patch_json`，累积在 `chat.state_json`，可回放。

## 文件位置

```
src/core/state.js                 解析 / 校验 / 合并 / 渲染 / 协议 / 补抽
src/service/chat.js               协议注入 + 剥离 + 补抽 + 状态事件
src/providers/fake.js             假模型（会吐状态块，用于无 key 验收）
web/{app.js,index.html,style.css} 状态栏面板 + 对话视图
tests/m3.mjs                      38 项验收
docs/06-m3-report.md              M3 报告
docs/shots/m3-*.png               真卡端到端截图
```

## 下一步：M4 记忆

1. `src/core/memory.js`：滚动摘要压缩（保留最近 8 条原文，其余压成 200–400 字摘要，
   新摘要与旧摘要合并）；`locked_note` 永不参与压缩。
2. `src/service/chat.js`：超阈值时异步压缩，写 `chat.summary` + `memory(kind='summary')` 归档。
3. 记忆面板 API：列出 / 新增 / 锁定 / 删除（`memories` 表已就绪）。
4. 验收：100 轮模拟（脚本灌消息）后摘要仍在预算内、锁定条不丢、检索召回仍准。
5. 之后是 M6 打磨：reroll / 续写 / 编辑后重生成、prompt 逐段全文视图、多 provider。

参考：`dev/misthill-local/src/memory.js`（已验证的压缩策略）。
