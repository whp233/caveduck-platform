# 交接 · 2026-11-15

## 状态

M0 数据层 ✅ · M1 卡系统 ✅ · M2 对话管线 ✅ · M3 状态栏 ✅ · M4 记忆压缩 ✅ · **M6 打磨（第一批）✅**
未做：M5 卡编辑器、多 provider 原生接口、群聊 / 表情图 / 导演层 / TTS。

```
npm test            → 264 项全绿（42 + 71 + 51 + 38 + 43 + 19）
npm run start:fake  → http://127.0.0.1:8787（内置假模型，无需 key）
npm start           → 真模型（界面「模型」里填 Base URL / 模型 / key）
```

远端：`https://github.com/whp233/caveduck-platform`（private，提交后 `git push` 即可）。
使用说明 `docs/07-usage.md`，界面取舍 `docs/08-ui-pass.md`，M6 细节 `docs/09-m6-report.md`。

## 现在能干什么

- 卡：导入（PNG / CHARX / JSON）、列表、详情、搜索、复制、删除、三种格式导出
- 会话：多会话、流式、可停止（半截入库）、首条话自动定标题
- **改与重来**：重生成（整轮 / 从某条用户消息起）、续写（prefill 拼接）、原地编辑、删除、提示词全文检查器
- 状态栏：`extensions.widget` 三件套；校验、补抽、模板渲染、默认收起成一行摘要
- 记忆：滚动摘要 + 锁定笔记 / 事实 / 角色状态面板
- 界面：OKLCH + light-dark 双主题、View Transitions、@starting-style、a11y、token 单源（`web/tokens.json`）

## 关键实现决定（别推翻）

1. 九段管线固定顺序，裁剪只按优先级；历史是唯一允许部分保留的段。
2. `post_history` 独立成最后一条 system（状态协议遵从率 83% vs 60%）；**续写时跳过**，否则破坏 prefill。
3. 模板归作者、值归模型；校验宁可丢不可写坏；`raw` 与 `body` 分存。
4. 记忆靠 `compacted_through_id` 进度标记，消息永不删；压缩失败不推进标记。
5. **回滚必须重放状态**（`_afterRollback`）：删消息后把剩余 `state_patch` 按序重放，并把压缩进度夹到现存最大 id。
6. provider 只认事件契约（delta / reasoning / usage / done）。
7. 前端动作完成后统一 `refreshChat()`，DOM 以服务端为准，不手写增量补丁。

## 下一步（按优先级）

1. **多 provider 原生**：`src/providers/anthropic.js`、`gemini.js`，事件契约不变；
   注意 Anthropic 的 system 是顶层字段、不支持多条 system —— `postHistoryPlacement:'inline'` 已有兜底。
   验收：三个 provider 共用同一份 `tests/provider-contract.mjs`（假 fetch 回放三家的 SSE 形状）。
2. **M5 卡编辑器**：12 段表单（basic / appearance / backstory / personality / speech / habits /
   life / worldview / relationship / secrets / guidelines / public-desc），写回走
   `PATCH /api/characters/:id` 的 `card` 合并（`mergeCard` 已就绪）；顺带做状态栏字段编辑器。
3. **分支对话**：同一轮保留多个版本对比（现在重生成直接覆盖）。
4. **群聊 / 表情图 / 导演层**（P2）。

## 冷启动检查

```powershell
cd C:\Users\whp18\dev\caveduck-platform
npm test                 # 264 项
npm run start:fake       # 打开 8787 点两下
git log --oneline -5
```
