# G6 lorebook 编辑器实码级证据（offline reverse, 零网络请求）

来源 chunk（#654 已下载）：
- `i654/ed/47251-ad5aaac53073d11c.js` (471,275B) —— **编辑页 app/edit-work/[workId] 的 lorebook 编辑器组件本体**
- `i613/dl/61453-f3045c511f53acf3.js` (33,446B) —— **RoomUserNotes / note-groups API 客户端 + 条目 row↔model 映射**

## 1. lorebook 在编辑器里就是「用户笔记」(user notes) 家族
编辑器 UI 模块（47251）的 API 只出现 `/api/works/{id}` PUT 保存整个作品（lorebook 作为作品内嵌数组），
而"笔记/触发条件"的独立 CRUD 客户端在 61453：
- `GET/POST/PATCH/DELETE /api/user/note-groups`, `DELETE /api/user/note-groups/{id}`
- `GET /api/user/notes?groupId=&workId=&limit=30&cursor=`, `POST /api/user/notes`, `PUT /api/user/notes/{id}`, `PATCH /api/user/notes`（显示顺序批更新）, `DELETE /api/user/notes/{id}`

## 2. 条目对象字段全集（两份映射，互相印证）
### (A) 作品内嵌 lorebook 条目 —— 提交序列化器 `function O(e,editing)`（47251@37775）
每条 wire 字段：
```
{
  title: string,                 // 条目名（编辑器显示名，默认 "로어북 N"）
  key: string,                   // 关键词数组 join(", ") 的字符串（on-keywords/激活词）
  value: string,                 // 条目正文 content
  triggerMode: "keyword"|"always",
  offKeywords: string[],         // 失活关键词（advanced 模式，命中则停用该条目）
  turnRange: number (default 5), // 激活有效期（回合数，钳制 1..5）
  offTurnRange: number (default 5),
  folderId?: string              // 所属 lorebook 文件夹
}
```
过滤逻辑：正文非空 且 (triggerMode==="always" 或 keywords 非空) 才提交。

### (B) 编辑器加载反向映射 `function er(e)`（47251@46500）
从后端读到的条目 → 编辑器 state：
```
{ id, title||"로어북 N", keywords: (keywords || key.split(",").map(trim).filter(Boolean)),
  content: (content || value || ""), triggerMode||"keyword",
  offKeywords||[], turnRange||5, offTurnRange||5, folderId?(if string) }
```
即后端在不同层用 `key`/`value`（作品内嵌）或 `keywords`/`content`（notes API）两套命名——编辑器内部统一成 camelCase `keywords`/`content`。

### (C) notes API 独立映射（61453）—— row 反序列化 `x(r)` 与序列化 `k(e)`
读取：`{id, title, content, triggerMode: trigger_mode==="keyword"?"keyword":"always", keywords:string[], workId, groupId}`
写入 `k`：`{ title, content, trigger_mode, keywords, work_id, group_id }`（snake_case wire）

## 3. 触发规则语义（编辑器 UI 实码确认）
- `triggerMode` 二值 `always` | `keyword`（UI 两个 pill 按钮，行 256165/256627）
- `keyword` 模式 → 需 keywords 非空；命中 on-keywords 激活，命中 off-keywords 失活
- `turnRange`：条目被激活后有效回合数（默认 5，UI 步进器钳 1..5）
- 高级模式参数：`offKeywords / turnRange / offTurnRange`（默认 5），任一非默认即视为 advanced（hasAdvanced set 逻辑 @249195）

## 4. 条目如何挂到 work / character
- **作品(work)级 lorebook**：作品保存 body 内嵌 `lorebook: O(...)` + `lorebook_folders: [{id,name}]`（运行 36600 save payload）。
  `function H` 规范化 folder：只保留 `{id:string, name:string}`。
  保存端点：`PUT /api/works/{id}`（编辑）/ `POST /api/works` 或 `POST /api/works/new`（新建），body=JSON.stringify(form)。
- **角色(character)级 lorebook**：加载作品时 `characters[].lorebook`（每个 character 对象自带 lorebook 字段，行 54502-54522）。
- **用户级 notes**：通过 `work_id` / `group_id`(folder) 归属，`/api/user/notes?workId=&groupId=` 过滤。

## 5. 与 fact 648 契约 + fact 633 anchor4/6-lorebook-tail 的交叉印证
- fact 648 契约级模型（title/keywords/triggerMode always|keyword/插入位置/大小写）在本实码中**全部命中并被补全**：
  新增两维 `offKeywords`（失活关键词）+ `turnRange/offTurnRange`（回合窗口）；
  wire 的双命名（key/value vs keywords/content）+ work_id/group_id 归属也补全。
- fact 633 的 prompt cache 版本 `anchor4/6-lorebook-tail`：一致——lorebook 作为 prompt 的一个段（token 分解段名 `lorebook`，编辑器/聊天 UI 均引用 `tokenBreakdown.lorebook`），
  "tail" 即 lorebook 段拼在 prompt 尾部；条目按 `triggerMode/keywords/turnRange` 决定该回合是否注入该段。

## 6. 旁路线索（交规划者，本意图不测）
- 新发现 **`GET /api/works/{id}?view=source`**（行 48600，编辑器 `el()` 用）：编辑器从该端点加载作品原文。fact 645 只测了 `view=reader` 等变体未测 `view=source`；这是「编辑态 source」读取端点，可能像 jsx-* 一样对公开作品泄露未裁剪 lorebook 原文 —— 值得规划者用匿名/自有 JWT 低频实测。
