# eden-chat.com 逆向任务 — 规划状态（跨唤醒）

## 已闭环（按 fact）
- G2 已到真实源码级：fact 625（jsx-* 匿名 200，创作者 compiled 源码直读）
- G4 构建器实码：fact 629（模块83155 nt()，请求体不含提示词正文）
- G1 确证服务端拼装：fact 629（前端无 systemInstruction 常量/模板）
- G3 结构：fact 604（works JSON 字段全集离线闭环）
- G5 离线闭环：fact 635（chat-history/conversations 消费方 schema 全集）
- G7 离线佐证：fact 633/635（count-tokens oracle 通、token 分解消费路径）
- G1/G2/G3/G6/G7 证据矩阵已落盘 i630\EVIDENCE_MATRIX.md（fact 633）
- 激活路线封死链：fact 624/615/616（PATCH 409 门控、无客户端激活端点、consent 拒匿名）
- 云数据面封死：fact 617（表级）+ 628/637（rpc：PGRST202 差分枚举全封）
- 邮箱注册后端开放但邮件限流挡住：fact 631

## 在跑/在排
- [~] #636 running：email 注册重试→条件解锁 G4/G5/G7/G1 鉴权态补测（G1 复述路线唯一通路）

## G6 缺口推进
- [x] #634 → fact 638：works 子资源 lorebook 家族 401 封死；新线索 /api/characters/{id} 匿名 200（46.9KB 落盘 i634\，未解析）
- [ ] #639（新派，p9）：字段级解析 i634\ 两个 character body → 判定 G6/G3 是否匿名原文可读；裁剪则盲测 view 变体+角色枚举交叉
- [ ] #640（新派，p6）：零请求离线逆向 lorebook 编辑器/写入路径 + anchor4/6-lorebook-tail 消费链 → G6 数据结构离线契约

## 收官判定标准（供唤醒时核对）
- G6 若 639 命中 /api/characters 原文 → 直接闭
- G6 若 639/636 均封死 → 以「业务层+DB+子资源三重封死链（fact 638/617/637）+ 640 离线契约（编辑器字段全集+lorebook-tail 锚点消费链）」收尾，与 G1 的「服务端拼装确证（fact 629）+ jsx-* 真实源码级样例（fact 625）+ 证据矩阵」并列，作为达到目标的可证明形式
- G4/G5/G7 若 636 封死 → 已有 629/635/633 三层离线证据（构建器实码+消费方 schema+tokenizer oracle），可视为满足
- [ ] 收官：639/640/636 落盘后据 i630\EVIDENCE_MATRIX.md 逐项核对 G1–G7，评估是否满足 599，再 prove_goal
