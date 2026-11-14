# 交接 · 2026-11-15

## 状态

M0 数据层 ✅ · M1 卡系统 ✅ · M2 对话管线 ✅ · M3 状态栏 ✅ · **M4 记忆压缩 ✅**
未做：M5 卡编辑器、M6 打磨、群聊 / 表情图 / TTS。

```
npm test            → 245 项全绿（42 + 71 + 51 + 38 + 43）
npm run start:fake  → http://127.0.0.1:8787（内置假模型，无需 key）
npm start           → 真模型（界面「模型」里填 Base URL / 模型 / key）
```

**使用说明在 `docs/07-usage.md`**（跑起来 / 配模型 / 导卡 / 界面 / 数据备份 / 常见问题）。

## 现在能干什么

- 卡：导入（PNG / CHARX / JSON）、列表、详情、搜索、复制、删除、三种格式导出
- 会话：一张卡多个会话、流式对话、可停止（半截入库）、首条话自动定标题
- 状态栏：卡的 `extensions.widget` 三件套跑起来；校验、补抽、模板渲染
- 记忆：自动滚动摘要（保留 8 条 / 阈值 24 / 单批 ≤40）+ 锁定笔记 / 事实 / 角色状态面板
- 提示词预算面板；模型设置页；环境变量覆盖

## 关键实现决定（别推翻）

1. **九段管线固定顺序**，裁剪只按优先级；历史是唯一允许部分保留的段（从最老丢）。
2. **`post_history` 独立**成最后一条 system（状态协议遵从率 83% vs 60%）。
3. **模板归作者、值归模型**：`txt_*` 模型改了直接丢；插入值 HTML 转义。
4. **校验宁可丢不可写坏**：时间回退丢、好感度夹 0–100 且 ±5、非法类型丢并记 warning。
5. **`raw` 与 `body` 分存**：raw 原样（debug/重放），body 已剥离（历史 / 检索）。
6. **记忆靠进度标记，不删消息**：`compacted_through_id` 之前的进摘要，消息永远留着可回看；
   压缩失败不推进标记，绝不动已有摘要。
7. **中断与出错都保留已生成部分**。
8. **provider 只认事件契约**（delta / reasoning / usage / done），加厂商只写一个文件。

## 文件位置

```
src/core/{tokens,prompt,state,memory}.js     纯逻辑：估算 / 管线 / 状态 / 压缩策略
src/providers/{openai,fake,index}.js         流式 provider + 注册表
src/service/{library,chat,settings,memory}.js 卡库 / 对话 / 设置 / 记忆
src/server/app.js                            API + SSE + 静态
web/{index.html,app.js,style.css}            卡库 + 对话 + 状态栏 + 记忆面板
tests/m0..m4.mjs                             五套验收
docs/01..07                                   调研 / 计划 / 里程碑报告 / 先例 / 使用说明
```

## 下一步

**M5 卡编辑器**：12 个 section 的表单（basic / appearance / backstory / personality / speech /
habits / life / worldview / relationship / secrets / guidelines / public-desc），
写入走 `PATCH /api/characters/:id` 的 `card` 合并（`mergeCard` 已就绪），
状态栏字段也能在表单里改值与顺序。

**M6 打磨**：reroll / 续写 / 编辑历史后重生成；prompt 逐段全文视图（`withText` 参数已留）；
Anthropic / Gemini 原生 provider；快捷键与移动端细节。

**P2**：群聊（多角色同场）、表情图 / 立绘切换、导演层（先规划后写）、TTS / 出图。
