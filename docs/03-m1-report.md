# M1 里程碑报告：卡系统

> 2026-11-14。M0（数据层）之后接着做 M1，一次会话完成。
> 验收脚本：`tests/m1.mjs`（71 项）。全部命令都能在本机复跑。

---

## 1. 做了什么

| 层 | 文件 | 职责 |
|---|---|---|
| core | `crc32.js` | CRC-32（PNG 块、zip 条目共用） |
| core | `png.js` | 块遍历 / tEXt·zTXt·iTXt 解码 / 嵌卡 / 剥卡 / 1×1 占位图 |
| core | `charx.js` | zip 读写（store / deflate，CRC 校验）+ CHARX 打包解包 + `embeded://` 解析 |
| core | `card.js` | v1 / v2 / v3 归一化、校验、摘要、`toV2` / `toV3` / `mergeCard` |
| core | `cardio.js` | 字节 → {卡, 头像}；卡 → 字节（png / charx / json） |
| service | `library.js` | 文件 ↔ SQLite ↔ 头像文件（导入、列表、详情、改、复制、删、导出） |
| server | `app.js` | node:http 路由 + 8 个 API + 静态文件 + 路径穿越防护 |
| cli | `import.js` | 导入 / 列表 / 详情 / 导出 / 删除 |
| web | `index.html` `app.js` `style.css` | 卡列表 + 详情抽屉 + 拖拽导入（原生，无构建） |
| tests | `m1.mjs` | 71 项验收 |

架构上和 `docs/02-plan.md` §3 的差异只有一处：新增 `src/service/` 放「core 纯逻辑」与
「store 数据」之间的编排（计划里这块原本放在 `server/routes/import-export.js`，
但 CLI 也要用，抽出来才不用复制）。

代码量：`src/` + `web/` 共 2678 行，`tests/` 1099 行；零 npm 依赖（只用 Node 内置模块）。

## 2. 验收证据

```
node tests/m0.mjs   → OK  42 项全部通过（回归，未受影响）
node tests/m1.mjs   → OK  71 项全部通过
```

M1 覆盖的范围：

- **PNG**：嵌入/读取/替换/剥离；`chara` 与 `ccv3` 共存时优先 ccv3；zTXt 与 iTXt 也能读；
  CRC 坏块 strict 抛错、非 strict 仍能拿到卡；截断文件、5 万字大卡往返。
- **CHARX/zip**：条目往返、CRC 损坏抛错、不支持的方法明确报错、头像优先级
  （卡内 `assets` 声明 > `assets/icon/*` > 任意图）。
- **卡归一化**：v1 平铺 / v2 嵌套 / v3 幂等；未知字段保留；`tags` 逗号串、`alternate_greetings`
  单串、世界书数组都能纠正；非卡 JSON 明确拒绝；空名字是 error、缺描述是 warning。
- **导入导出**：三种格式互转；PNG 导出同时写两个块；v2 导出列出有损字段；
  文件名清洗；1×1 占位图不当头像。
- **卡库**：导入落库 + 头像落盘 + 剥卡；改段落同步冗余列；复制另存头像；删除连头像一起删。
- **HTTP**：健康检查、列表、详情、上传（octet-stream）、坏文件 422、导出带
  `content-disposition`、头像可访问、PATCH/复制/DELETE、路径穿越被挡、404/405。

**真卡验证**（不是我造的测试卡）：用 `misthill-local/data/card/card.v3.json`
（迷雾山庄私立女校，3573 字，原站公开接口抓的）跑：

```
json 导入: 迷雾山庄私立女校 v3 0 warnings
PNG 往返不一致字段: 无
CHARX 往返 name: 迷雾山庄私立女校 描述一致: true
v2 PNG → v2 chara_card_v3 名字: 迷雾山庄私立女校
```

浏览器实测（Edge headless，1280×800 与 390×780 两档，零 console 错误）：
`docs/shots/m1-list.png`、`docs/shots/m1-detail.png`、`docs/shots/m1-mobile.png`。

## 3. 关键取舍

1. **头像剥卡再存**。PNG 卡里图和卡是绑着的；导入后卡进数据库，图里再挂一份卡纯属浪费，
   而且「头像文件」和「卡数据」会出现两份真源。所以存的是剥掉卡块的图，导出时再嵌回去。
2. **导出 PNG 写两个块**（`ccv3` + `chara`），换取 SillyTavern 老版本兼容；代价是文件里
   卡存两份（39KB 的卡导出后约 100KB）。要省体积就只写 ccv3，`exportBuffer` 里一行的事。
3. **v2 是有损转换**，不假装无损：`nickname` / `group_only_greetings` / `assets` 会掉，
   `exportBuffer` 用 `dropped[]` 把丢掉的字段名带回来，CLI 直接打印。
4. **1×1 占位图不当头像**。Caveduck 导出的卡没有立绘，导出成 PNG 后头像是个 1×1 透明图，
   在列表里等于一块空白；判断面积 ≤ 4 就丢弃，前端显示名字首字。
5. **zip 只认 store/deflate、不写 zip64**。卡包用不到；遇到就报错，不赌「应该能读」。
6. **校验分级**：名字空是硬错误（`ok:false`，导入 422），缺描述/缺开场白只是 warning ——
   半成品卡照样能先进库改，比拒收好用。

## 4. 已知缺口

- 卡编辑器表单（12 个 section）还没做，现在只能导入和改 JSON 段落 → M5。
- 世界设定（world）有表和仓储，但导入时不关联，界面上也没有入口 → P1。
- 会话列表、聊天、状态栏、记忆面板都没接 → M2–M4。
- 前端无路由，刷新后不保留当前打开的卡（M1 只需要「导入后能看到」）。
- 大卡（>200KB 文本）只给 warning，不做自动裁剪 —— 裁剪属于提示词管线的活（M2）。
