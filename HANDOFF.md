# 交接 · 2026-11-14（晚）

## 状态

M0 数据层 + M1 卡系统已完成并验收。**聊天还没接。**

```
npm test          → M0 42 项 + M1 71 项，全绿
node src/server.js → http://127.0.0.1:8787（卡列表 / 详情 / 导入 / 导出可用）
```

## 现在能干什么

- 导入 SillyTavern PNG（`chara` / `ccv3` 块）、`.charx` 卡包、裸 JSON（v1/v2/v3）
- 列表 / 搜索 / 详情（各段字数、校验提示、世界书条目数）
- 改名改段落、复制、删除（连会话和头像文件一起清）
- 导出 PNG / CHARX / JSON（可指定 v2，会报告有损字段）
- 网页拖拽导入；命令行 `node src/cli/import.js ...`

## 关键实现决定（别推翻）

1. **头像存剥掉卡块的图**，`data/assets/<id>.png`，库里只存相对路径。
2. **导出 PNG 同时写 ccv3 + chara**（兼容老读取器），文件里卡存两份。
3. **v2 导出有损**，`dropped[]` 会带出丢掉的字段名，别当 bug。
4. **1×1 占位图不当头像**（面积 ≤4 丢弃），前端显示名字首字。
5. **zip 只支持 store/deflate + CRC 强校验**，zip64 明确报错。
6. **校验分级**：名字空 → 导入失败；缺描述/开场白 → warning 仍然入库。

## 文件位置

```
src/core/{crc32,png,charx,card,cardio}.js   纯逻辑，可在测试里单独调
src/service/library.js                       文件 ↔ DB ↔ 头像
src/server/app.js + src/server.js            HTTP + 入口
web/{index.html,app.js,style.css}            列表 + 详情抽屉
tests/m1.mjs                                 71 项验收（含 HTTP，起随机端口）
docs/03-m1-report.md                         里程碑报告 + 取舍 + 缺口
docs/shots/                                  浏览器实测截图（列表 / 详情 / 移动端）
```

## 下一步：M2 对话 MVP

`docs/02-plan.md` §4 的提示词管线（9 个有序段 + 预算裁剪）→ `src/core/prompt.js`；
`src/providers/openai.js`（OpenAI 兼容）+ `index.js` 统一 `stream()`；
`src/server/routes/chat-stream.js`（SSE：组装 → 调用 → 落库）；
`src/core/tokens.js`（中文 2.2 字符/token，用服务端 usage 回填校正）。

验收标准：能对着已导入的迷雾山庄卡聊起来，首字 < 2s，可中止，刷新后消息还在，
`messages.body` 与 `raw` 分离存（M0 已支持）。

底座参考：`C:\Users\whp18\dev\misthill-local` 的 `llm.js` / `prompt.js`（1646 行，已验证）。
