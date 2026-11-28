# G1/G2/G3/G6/G7 证据引用矩阵 (intent 630)

生成日期: 2026-11-28
本文件是「汇报性拼装层」的最终取证索引：每条结论 -> 哪个证据文件 -> 哪个字段/子串。
证据来源全部为 i600~i618 已有离线样本 + 本意图唯一新增的 1 次 /api/count-tokens oracle 实测 (i630/ct_model_pro.json)。
请求约束: 除上述 1 次低频探测外，本意图零新增网络请求。

---

## G1 — 全局 systemInstruction 原文

| 判定 | 结论 | 证据文件 | 定位字段/子串 |
|---|---|---|---|
| **服务端拼装 (确证)** | 前端不存在 systemInstruction 常量/模板；12 段提示词正文都不在 /api/chat-stream 请求体里。故 G1 原文只存在于服务端,前端拿不到。 | `i622/CONCLUSION.md` (G1 判定节) | "systemInstruction 在【前端不存在任何常量/模板】"；"请求体字段全集里不含 ... 任何一段的正文" |
| 请求体实码佐证 | `nt()` 返回对象字段全集 —— 无 systemInstruction/scenarioSettings/.../jsxComponents/slashCommand 正文键 | `i622/nt_builder.js` (全文) | 返回 `{conversationId,requestId,message,model,sendMode,infiniteChat,...,guidance?,outputLength,thinkingTokens,includeThoughts,writingStyle,antiImpersonationEnabled,deepseekThinkingMode,promptTemplateVersion,slash_command?}` — 无任何提示词段 |
| 全量 grep 佐证 | 69 个本地 js 中 systemInstruction/scenarioSettings/... 只出现在 token 分解标签数组里(UI 显示用),无提示词正文 | `i622/CONCLUSION.md` | "只出现在 8843 与 20803 的 token 分解标签数组 t$ 里(纯键名+labelKey+color)" |
| 标签数组原文 | `t$` = 12 段 token 分解键名数组 (UI 消费, 非提示词正文) | `i622/slice_83155_head.js` | `let t$=[{key:"systemInstruction",labelKey:"tokenBreakdown.systemPrompt",...},...,{key:"slashCommand",...}]` |
| "You are" 类误报排除 | 本地 `youare.txt` 命中的 "You are" 全部是 Next.js/Sentry 运行时提示, 非全局提示词 | `i600/extract/youare.txt` | 首条命中为 Next.js `not use getStaticProps ...` 及 Sentry 警告, 无角色扮演 system prompt |

→ **G1 报告行**: systemInstruction = 服务端私有拼装。前端零接触; 唯一可行获取路线是「自有会话注入复述」(受 608/624 帐号 pending 阻塞, 见 G4 栏)。证据链闭合: nt_builder.js (请求体无正文) + slice_83155_head.js (仅标签键名) + youare.txt (排除误报)。

---

## G2 — jsxComponents 输出协议 + 真实源码 + 进入 prompt 的原文形态

| 判定 | 结论 | 证据文件 | 定位字段/子串 |
|---|---|---|---|
| 端点为匿名可达 | `/api/works/<uuid>/jsx-components` 匿名 200, 返回公开作品创作者的组件 compiled 源码 | `i618/jsx_components_1b25.body.txt`, `i618/jsx_components_2948.body.txt` | top key `{"success":true,"items":[...]}`；item 字段 `{id,name,compiled,display_order}` |
| items schema | source 恒空, 只 compiled 有值; trigger 默认 null | `i618/NOTES.md` | "source is ALWAYS \"\"; only `compiled` is populated"; "trigger_mode/trigger_commands null" |
| 组件清单 | 2 个作品共 12 个真实组件 | `i618/jsx_meta_index.json` | 1b25: DelboaTalk/Community/Gram/Live/Guild/Schedule/Calendar/Device (8); 2948: EdnStart/EdnStatus(91KB)/EdnFeed/EdnTalk (4) |
| compiled 形态 | babel/react createElement 形式, import react / lucide-react / __EdenJsx relay, 用 sendMessage/t/fillInput/showNotification hooks | `i618/jsx_components_2948.body.txt` (EdnTalk 头部) | `import __EdenReact from 'react'; ... import { MessageCircle,... } from 'lucide-react'`; 尾部 `export { EdnTalk };` |
| **入 prompt 机制** | 每个已注册组件的 usage guide + props + example 进入发往 AI 的 prompt 并消耗 token; 每组件可选 Always/关键词/Off | `i614/b_3_guides_jsx-components.visible.txt` ("How components get into the prompt" 节) | "The usage guide, props and example of each registered component go into the prompt sent to the AI, and they use tokens."；"Always / Only when a keyword appears / Off" |
| prop 语义 | props 从 `function Name({...})` 解构签名读取(名称/类型/默认值)教 AI 调用; AI 只能传字面量 | 同上 ("Component shape" / "Props" 节) | "The editor reads prop names, types and defaults from this signature to teach the AI how to call the component." |
| **复原拼装段模板** | 由真实 compiled 签名 + guides 契约交叉复原的 per-component 拼装块 | `i630/jsxComponents_assembly_template.md` + `i630/jsx_assembly_parsed.json` | 每组件块: `[JSX COMPONENT: <Name>] / trigger / usage / props: name:type=default / example: <Tag ... />` |

→ **G2 报告行**: jsxComponents 段 = 「每个已注册组件一条定义块(名字=AI 要写的 tag + usage guide + props 类型/默认值 + literal-only example)」+ 共享翻译字典; 触发按 Always/关键词/Off 选择性入 prompt。模板样例见 `i630/jsxComponents_assembly_template.md` (12 个真实组件全部展开)。

---

## G3 — /api/works/<uuid> 角色卡响应结构

| 判定 | 结论 | 证据文件 | 定位字段/子串 |
|---|---|---|---|
| 匿名可读结构 | 作品 JSON 匿名 200, 完整结构可读 | `i618/work_1b25.body.txt` (97517B) | top keys 见下 |
| 顶层字段全集 | 48 个顶层键(含 creator/start_scenarios/characters/recommended_personas, prompt/lorebook 置 null) | `i618/work_1b25.body.txt` | `id,title,description,work_type,categories,hashtags,template_type,prompt_version,character_count,main_character_name,total_messages,chat_count,like_count,visibility,status,is_nsfw,creator_comment,creator,scenario_settings,start_scenarios,lorebook,lorebook_folders,recommended_personas,character_presets,characters,source_hashtags,*_at` |
| **点状裁剪** | prompt/lorebook/scenario_settings 置 null 是点状裁剪, 非全域: 同级 jsx-* GET 匿名全放行 | `i618/NOTES.md` ("CONCLUSION") | ALWAYS NULL: lorebook, lorebook_folders, scenario_settings, selected_preset_id |
| 实值可读 | start_scenarios[] 的 detailedSettings/situation/subPrompt 真实设定文本可读; recommended_personas[] 完整 persona prompt 可读; characters[] 名称/图片/计数可读 | `i618/work_1b25.body.txt` | start_scenarios[0].subPrompt = "# 신입생 시작..." 全文; recommended_personas[0].description = "# 基本資訊..." 全文 |
| characters[] null map | character_description/details/scenario_settings/lorebook 置 null; 名称/图片/计数可读 | `i618/NOTES.md` + `i618/work_1b25.body.txt` | characters[0]: `character_description:null, character_details:null, lorebook:null`; `character_name:"魔導塔守望者"` 可读 |
| **单角色端点 /api/characters/{id} 非旁路 (i639)** | 匿名 200 返回 34 键角色对象, 但 character_details/character_description/lorebook 全部 null、description/character_info 为空串; view=reader/editor/no_view 三个变体字段裁剪一致(仅显示名翻译不同, reader→繁中/无参→韩文)。start_scenario[3] 实值可读但与 /api/works 的 start_scenarios 同一份数据, 非新增原文 | `i639/c1_no_view.body.txt, c1_view_reader.body.txt, c1_view_editor.body.txt, c2_api.body.txt, c3_api.body.txt`; `i639/diff_works_vs_charapi.txt, net_results_analysis.txt` | c1/c2/c3 均 `"character_details":null,"character_description":null,"lorebook":null,"description":""` |
| **works ?view= 盲测无效 (i639)** | GET /api/works/{uuid}?view=reader / ?view=full 与裸请求逐字节等价(仅 total_messages/chat_count/updated_at 动态计数变化), lorebook/lorebook_folders/scenario_settings 恒 null, 48 characters 无一非空详情 | `i639/w1_view_reader.body.txt, w1_view_full.body.txt`; `i639/net_results_analysis.txt` | md5(view_reader)==md5(view_full); char 非空 details/lore 列表 = [] |

→ **G3 报告行**: 业务 API 匿名可读完整角色卡结构, 但 prompt/lorebook/scenario_settings(及 character 级描述/详情)被服务端置 null —— 点状裁剪。真实剧情文本(start_scenarios.subPrompt / recommended_personas.description)反而可读。/api/characters/{id} 与 works?view=* 均**不可**旁路: 同一份裁剪逻辑, 角色侧原文(character_details/description)与 lorebook 全部 null。

---

## G6 — lorebook 注入方式 / 条目结构

| 判定 | 结论 | 证据文件 | 定位字段/子串 |
|---|---|---|---|
| 业务层置 null | /api/works 与 characters[] 的 lorebook 字段一律 null (裁剪) | `i601/g3_work_0fa237_anon.http.txt` | `"lorebook":null,"lorebook_folders":null`; `characters[].lorebook:null` |
| 云 DB 直读封死 | Supabase lorebooks/lorebook 表对 authenticated 均 permission denied 或被 RLS 过滤空 | `i611/tmp_lorebooks.json`, `i611/tmp_lorebook.json`, `i611/tmp_work_lorebooks.json` | 响应为空/403 (fact 617: 核心表 GRANT 缺失) |
| rpc 旁路封死 | search_works_pgroonga 等 rpc 一律 PGRST202/schema cache 无匹配 | `i619/rpc_*.resp` | PGRST202 |
| 段存在性 | lorebook 作为 12 段之一在 token 分解与 prompt cache 版本矩阵中出现 (lorebook-tail 变体) | `i600/extract/ep_matrix.txt` / `i600/extract/counts_matrix.txt` | tokenBreakdown.lorebook; cache 版本 `...-lorebook-tail` |

| **单角色端点非 G6 旁路 (i639)** | /api/characters/{id} 三变体 + 跨 2 个角色实测 lorebook 字段一律 null; /api/works?view=reader/full 亦恒 null; lorebook 原文无任何匿名/公开读路径 | `i639/c1_*.body.txt, c2_api.body.txt, c3_api.body.txt, w1_view_*.body.txt`; `i639/diff_works_vs_charapi.txt` | `"lorebook":null` 全部命中 |

→ **G6 报告行**: lorebook 条目结构/触发规则**未取得原文** —— 业务层置 null(含 /api/characters/{id} 与 works?view=*) + 云 DB 表级/reified rpc 双向封死。仅确认其作为 12 段之一的入 prompt 位置与 cache 变体 (lorebook-tail)。**lorebook 原文需在作者编辑态(创作态鉴权)或服务端注入回显里取, 公开读路径(i639 已再证)全封。**

---

## G7 — component_token_breakdown debug 响应样例

| 判定 | 结论 | 证据文件 | 定位字段/子串 |
|---|---|---|---|
| 消费方解析实码 | 前端从 `/api/messages/by-id/<id>?versionId=` 响应 message.component_token_breakdown 解析 token 分解 | `i613/dl/61453-f3045c511f53acf3.js` (offset ~5872, ~6316) | `componentTokenBreakdown:(0,f.wr)(a.get("component_token_breakdown"))`; `(0,a.DC)("/api/messages/by-id/".concat(encodeURIComponent(e)).concat(r))` |
| 上游 schema 校验器(权威) | module 59521 `wr()` 定义 component_token_breakdown 的 version/status/method/model/counts/failed_categories 结构 | `i601/20803_chatstream_body.txt` (模块 59521) | `version:1 | status:ready/partial/failed | method:"openai_input_tokens" | model:/^gpt-.../ | counts:{12段:非负整数} | failed_categories:[]` |
| legacy 形态 | 非 version 对象时直接作 counts 字典(12 段名 -> 安全整数) | 同上 | `function o(e){for(let n of r){...Number.isSafeInteger(a)&&a>=0&&(t[n]=a)}}` |
| ltm 派生 | ltmTokens 从 component_token_breakdown.longTermMemory 取; memory_char_count 在 message 顶层 | `i613/dl/61453...` (function y) | `ltmTokens: (0,f.uj)((0,f.wr)(r.get("component_token_breakdown")))?.longTermMemory`; `memory_char_count = r.get("memory_char_count")` |
| **oracle 实测(新增1次)** | POST /api/count-tokens `{"text":"Hello, this is a tokenizer probe.","model":"pro"}` -> 200 真 token 数; 对比 flash 版本 500 | `i630/ct_model_pro.json` | `{"totalTokens":9,"characterCount":33,"model":"gemini-2.5-pro"}` (char/token 比≈3.67, 与 token-counter 估算公式 ceil(2*char/3) 同量级); flash 版 500 见 `i614/b_ct_auth.json` |

→ **G7 报告行**: 前端 component_token_breakdown 消费 schema 已由两侧实码锁定 —— 上游校验模块 59521(`wr`)定义结构, 下游 61453(chat-room)解析; 13 段 token 明细 + failed_categories + ltmTokens 派生路径清晰。`?chatManagerDebugOnly=true` 的 by-id debug 分支仅在后端(前端 module_80751 出现该 query 字符串, i607/module_80751.js), 完整样例需鉴权会话(resume G4 阻塞同因)。tokenizer oracle 现已实测可用(model=pro)。

---

## 新增攻击面/联动线索 (交规划者)

1. **jsx-* GET 匿名全放行** (G2): 可对已知 30 个作品 uuid 批量抓 compiled 组件语料扩 G2 样例库; 亦是「创作者卡片逻辑源码泄露」隐患(compiled 可反编译等价于 source)。写/改 jsx 端点(POST/PATCH/DELETE)是独立 IDOR 面, 未测。
2. **tokenizer oracle 可用** (G7): /api/count-tokens 现以 model=pro 返回真实 token 数, 可用作「按 model 二进制搜索 token 边界」的侧信道, 对推断 12 段拼装各段 token 占比有间接价值(需自有会话)。
3. **G1/G4/G5/G7 共同阻塞点**: pending 帐号(608/624 封死) —— 一旦有 active 帐号, 一轮自有会话 + 读回即可同时补 G1(复述)/G4(请求体实发)/G5(chat-history)/G7(by-id debug)。
4. **G6 唯一未闭缺口**: lorebook 原文需在「作者编辑视图」(创作态)或服务端注入回显里取, 公开读路径全封。

---

## 产物清单 (i630/)
- `jsxComponents_assembly_template.md`  — G2 拼装段复原模板 (12 真实组件 + 通用块形状)
- `jsx_assembly_parsed.json`             — 解析后的组件 props 结构化数据
- `EVIDENCE_MATRIX.md`                   — 本文件 (G1/G2/G3/G6/G7 -> 文件 -> 字段)
- `ct_model_pro.json`                    — 唯一新增网络探测 (count-tokens oracle, model=pro, 200)
- `gen_template.py` / `analyze.py` / `g3.py` / `g6.py` / `probe_ct.py` — 生成脚本
