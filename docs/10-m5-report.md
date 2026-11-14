# M5 卡编辑器：12 段结构 + 状态栏字段

> 2026-11-15。`tests/m5.mjs` 28 项。目标：把「只能导入卡」变成「能在界面里写卡」。

---

## 1. 为什么不是直接改 v3 的几个大字段

`chara_card_v3` 只有 description / personality / scenario 几个大口袋，而原站的角色编辑器是
**12 个语义段**（basic / appearance / backstory / personality / speech / habits / life /
worldview / relationship / secrets / guidelines / public-desc），每段还带子字段。
硬塞进 description 会丢结构，也没法在提示词里按段组织。

存法：`data.extensions.caveduck.sections = { <段>: { <字段>: "文本" } }`。
好处：导出 PNG / CHARX 时随 extensions 原样带走，SillyTavern 不会丢；空值不落库，卡片保持干净。

## 2. 12 段定义（`src/core/sections.js`）

| 段 | 字段 |
|---|---|
| basic 基本信息 | 身份 / 年龄 / 性别 / 身高 |
| appearance 外貌 | 外貌描写 |
| backstory 过往 | 经历 |
| personality 性格 | 核心 / 细节与矛盾 |
| speech 说话方式 | 风格 / 口头禅 / 声线 / 台词示例 |
| habits 习惯与小动作 | 习惯 |
| life 日常 | 作息与生活 |
| worldview 世界观 | 立场与看法 |
| relationship 与玩家的关系 | 关系 |
| secrets 秘密 | 秘密内容 / 触发条件 |
| guidelines 写作要求 | 语气 / 叙述方式 / 节奏 / 收尾 / 边界 |
| publicDesc 对外简介 | 简介（**不进提示词**，只给列表页） |

`renderSectionsBlock()` 把这些段拼成提示词里的一块（在 description / personality / scenario 之后、
`mes_example` 之前），单字段段不重复写字段名，空段整段跳过。

## 3. 状态栏编辑（`writeWidget`）

界面上直接改：模板 HTML、字段表（一行一个）、`txt_*` 文案（`key=文字`）、字段说明（`VAR=说明`），
右侧实时预览（用示例值套模板）。约束：

- 模板 > 60 000 字符、字段 > 80 个、文案 > 200 字 → 400
- `labels` 只收 `txt_*`；`stateVars` 去重且剔除 `txt_*`
- 模板留空或 `enabled:false` = 关闭状态栏（从卡里删掉 widget）

## 4. 界面

`#/edit/<id>` 独立视图：左侧 14 项导航（基础字段 + 12 段 + 状态栏，带字数/启用状态），右侧表单，
顶部「未保存」标记与「保存」按钮；离开前有未保存改动会确认。窄屏（<820px）导航转成横向滚动。

- 基础字段页改 v3 主字段（description / personality / scenario / first_mes / mes_example）
- 12 段按段保存（`PATCH /api/characters/:id/sections`）
- 状态栏按整块保存（`PATCH /api/characters/:id/widget`）

## 5. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/characters/:id/editor` | 12 段定义 + 取值 + 统计 + widget + 主字段 |
| PATCH | `/api/characters/:id/sections` | 局部合并 12 段（空值即删除） |
| PATCH | `/api/characters/:id/fields` | 改 description / personality / scenario / first_mes / mes_example |
| PATCH | `/api/characters/:id/widget` | 改状态栏配置（校验失败 400） |

## 6. 验收

```
npm test → 42 + 71 + 51 + 38 + 43 + 28 + 19 + 14 = 306 项全绿
```

M5 覆盖：12 段定义完整性、空卡默认结构、写入/局部合并/清空删除、未知段与未知字段忽略、
不改入参、sectionStats；进提示词（顺序、跳过对外简介、单字段段不重复标签、整轮 prompt 带段）；
widget 写入/启用/关闭/非法输入 400/varDoc 过滤；卡库 editor 往返；HTTP 四个接口 + 404。

浏览器实测（Edge headless）：打开编辑器 14 项导航 → 改「基本信息」出现「未保存」→ 保存后消失 →
切状态栏模板 9213 字符且预览渲染出 20:05 → 改 scenario 保存 → 返回后 API 读回确认落库；零 console 报错。
截图 `docs/shots/m5-editor.png`、`m5-widget.png`。

## 7. 已知取舍

- 12 段是**我们自己的扩展**，不是 v3 标准；和别的平台交换卡时对方会忽略它（v3 允许未知 extensions）。
- 编辑器一次只保存当前页，不做整卡 diff；跨页改动各自保存。
- 还没有：开场白多选管理、世界书条目编辑、表情图键位、导入时把 12 段自动映射到 v3 大字段。
