# 先例盘点 2：2026-11 的「进阶版酒馆」生态

> 问题：有没有人做过类似的东西？「更好的酒馆」有开源的实现吗？
> 结论先说：**有，而且不少；但「状态栏 widget 协议 + 分层记忆 + 独立世界实体 + 多卡库」
> 这一组能力，目前只有商业站（Caveduck）把它们拧在一起。** 开源的要么只做前端，要么只做记忆层。

---

## 1. 一线（能直接当底座 / 会撞车）

| 项目 | 形态 | 与本项目重合的部分 | 缺口 / 断点 |
|---|---|---|---|
| [SillyTavern](https://github.com/SillyTavern/SillyTavern) | Node + 原生 JS，本地单用户 | 卡生态（chara_card_v2/v3、PNG 嵌卡）、世界书、prompt manager、正则 | 没有服务端数据层（全在 localStorage/文件），没有多卡库与检索，没有状态栏概念；代码库巨大且与 UI 深度耦合 |
| [Luker](https://github.com/funnycups/Luker)（`LLM Frontend for Power Users. Better SillyTavern.`） | 2026-02 起，独立分支实现 | 图谱式长期记忆、多智能体场景规划（Director，带 pacing track）、AI 改卡（逐条 diff）、局域网同步、Android 端跑完整后端 | **仓库只发版、不给源码**（README 取不到，release 页是唯一入口），不能当可 fork 的底子；能力取向是「重度调参向」，不是「服务端卡库」 |
| [TauriTavern](https://github.com/Darkatse/TauriTavern) | Tauri/Rust 重写的老酒馆（2k+ star） | 把 ST 搬成桌面 App，性能更好 | 同一套浏览器端数据模型，没解决卡库/记忆/状态栏 |
| [RisuAI](https://github.com/kwaroran/RisuAI) | Svelte，本地/网页/App | CHARX(V3) 导入导出、表情图、正则脚本、插件 | 以单会话为中心；没有状态栏等价物；没有多卡服务端库 |
| [Agnai](https://github.com/agnaistic/agnai) | SvelteKit + Mongo，多用户自托管 | 真多用户、角色/会话归属、群聊 | 记忆是「条目+向量」，不是叙事摘要；无 widget；要 Mongo |
| [OmniTavern](https://github.com/dghiffjd7/OmniTavern) / [SmartTavern](https://github.com/Lianues/SmartTavern) / [sillyChat](https://github.com/bilimited/sillyChat) | 后端引擎 / 前后端 / Flutter 客户端 | 兼容酒馆生态、更现代的工程结构 | 都停在「聊天前端」层，没有卡库 + 状态栏这套产品化能力 |

## 2. 只解「记忆 / 状态」这一块的（可以借鉴设计，不能直接合）

| 项目 | 做法 | 值得我们抄的点 |
|---|---|---|
| [KokoroMemo 心忆](https://github.com/CyrilPeng/KokoroMemo) | 本地 OpenAI 兼容**代理**，夹在客户端与 API 之间；SQLite 存卡/记忆/状态板；新记忆进「收件箱」人工审核 | 「状态板」与「长期记忆」分开：状态板放当前场景/关系/任务/物品，记忆卡才长期化；**记忆审核队列**避免模型乱记 —— 我们的 `locked_note` + `facts` 分层可以吸收这个思路 |
| [chronicler](https://github.com/yantrikos/chronicler) | 自托管，canon/heuristic/reflex 三层写入 + 检索期 ACL + MCP | 分层写入策略（哪些轮次值得写、写哪层）比「全塞向量库」靠谱 |
| [AetherState](https://github.com/juggernaunt46-star/AetherState) | 给 ST 用的状态追踪卡 + 会话体验切换 | 它追的字段清单（在场人物/服装/装备/伤病/关系/位置/时间/秘密）就是状态栏该有的变量表 |
| otaku（PyPI） | 终端/网页前端，头 20 条 + 尾 150 条固定发送，中间折叠成摘要 | 「头尾锁定 + 中段摘要」的预算策略 |

## 3. 所以我们要做的到底是哪一格

```
                  卡生态        服务端卡库     分层记忆    状态栏 widget    世界实体   多角色库
SillyTavern        ✅            ❌            Δ          ❌              ✅        ❌
RisuAI             ✅            ❌            Δ          ❌              Δ         ❌
Agnai              ✅            ✅(Mongo)     Δ(向量)     ❌              ✅        ✅
Luker              ✅            Δ(本地图谱)    ✅         部分            ✅        ✅   ← 但闭源
KokoroMemo         —（代理）      ❌            ✅         ✅(状态板)       ❌        ❌
Caveduck(原站)      ✅            ✅            ✅         ✅              ✅        ✅   ← 闭源 SaaS
本项目             ✅            ✅(SQLite)    ✅         ✅              ✅        ✅
```

**差异点就三件**：
1. **状态栏是三件套协议**（模板 + 标签 + 变量表），模型只能填变量、不能改界面 —— 开源侧没人这么做；
   已在 `dev/misthill-local` 实测：post-history 注入 + 漏写补抽，遵从率 6/6。
2. **记忆分层 + 锁定**：`locked_note` 永不参与压缩，其余按窗口→摘要→检索三层替换。
3. **服务端卡库**：SQLite 单文件 + FTS5 逐字切分，卡/世界/会话/消息都有归属，能跑在手机上。

结论：**不需要 fork 任何现有项目**。它们要么闭源（Luker / Caveduck），要么卡在浏览器端数据模型上
（SillyTavern 系）。我们要的层（数据 + 提示词管线 + 状态协议）恰好是它们都没做的那一层。
借鉴清单按上表第 2 节取：KokoroMemo 的审核队列、chronicler 的分层写入、otaku 的头尾锁定。

---
数据来源：2026-11-14 的 GitHub / 项目文档快照。star 数只作参考，不作为质量判断。
