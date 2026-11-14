# caveduck-platform

类 Caveduck 的本地 AI 角色扮演平台。**状态：M0 数据层 + M1 卡系统已跑通，聊天还没接。**

```
docs/01-research.md    调研：先例 / 原站功能面 / 三个技术点实测 / DZMM 方法论
docs/02-plan.md        实施计划：功能矩阵 / 选型 / 架构 / 提示词管线 / 里程碑
docs/03-m1-report.md   M1 里程碑报告：做了什么、验收证据、已知取舍
src/core/              crc32 / png / charx / card / cardio —— 纯逻辑，不碰 IO
src/store/             db(迁移) / characters / chats / messages / memories / search(FTS)
src/service/library.js 卡库：文件 ↔ 数据库 ↔ 头像
src/server/app.js      node:http 路由 + API + 静态文件
src/cli/import.js      命令行：导入 / 列表 / 详情 / 导出 / 删除
web/                   卡列表 + 详情抽屉（原生 ES 模块，无构建）
tests/m0.mjs           数据层验收（42 项）
tests/m1.mjs           卡系统验收（71 项）
spike/                 三个可复跑的技术验证脚本
```

## 跑起来

```bash
node src/server.js          # http://127.0.0.1:8787
npm test                    # M0 + M1 全部验收
```

导入一张卡：

```bash
node src/cli/import.js 卡.png            # SillyTavern PNG（chara / ccv3 块）
node src/cli/import.js 卡.charx          # CHARX 卡包（card.json + assets/）
node src/cli/import.js card.json         # 裸 JSON（v1 / v2 / v3 都吃）
node src/cli/import.js --list
node src/cli/import.js --show 迷雾山庄
node src/cli/import.js --export 迷雾山庄 --format charx --out ./
```

也可以直接把卡拖进网页，或点右上角「导入卡」。

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活 + 卡数 |
| GET | `/api/characters?q=` | 列表（带摘要、会话数、头像 URL） |
| POST | `/api/characters` | 新建空卡 `{name}` |
| POST | `/api/characters/import?filename=x.png` | 原始字节上传导入（octet-stream） |
| GET | `/api/characters/:id` | 完整卡 + 校验结果 |
| PATCH | `/api/characters/:id` | 改名 / 改段落（`{name, card:{...}}`） |
| DELETE | `/api/characters/:id` | 删卡 + 会话 + 头像文件 |
| POST | `/api/characters/:id/duplicate` | 复制 |
| GET | `/api/characters/:id/export?format=png\|charx\|json&spec=v3\|v2` | 下载 |

## 已拍板的结论（都有实测证据）

1. **数据层 `node:sqlite`**：Node 24.16 内置 SQLite 3.53，3000 条含 FTS 双写 1.6s，WAL 可用，零依赖。
2. **中文检索必须 unicode61 + 逐字切分**：FTS5 的 trigram 只按 3 字符切，中文两字词全漏。
3. **三种卡格式全部零依赖**：PNG（`ccv3`/`chara` 文本块）、CHARX（手写 zip）、JSON（v1/v2/v3 归一化到 v3）。
4. **头像单独存文件**、库里只存相对路径；从 PNG 导入时把卡块剥掉再存（卡已经结构化入库，图里不用再塞一份）。
5. **导出 PNG 同时写 `ccv3` 与 `chara`**：老读取器只认 chara，新读取器优先 ccv3 —— 代价是文件里卡存两份。

## 底座与下一步

单卡版 `C:\Users\whp18\dev\misthill-local` 已验证 SSE 流式、状态块解析、摘要压缩；
平台版按 `docs/02-plan.md` §7 推进，下一步 **M2 对话 MVP**：提示词管线 + provider + SSE + 消息落库。
