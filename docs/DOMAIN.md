# Marvis PA · 领域模型索引

> 术语、模块边界、跨模块不变量的入口。整体链路见 [`OVERVIEW.md`](OVERVIEW.md)；每个模块的 schema / 状态机在 `modules/*.md`；架构见 [`ARCHITECTURE.md`](ARCHITECTURE.md)，方法论见 [`METHODS.md`](METHODS.md)，里程碑见 [`PLAN.md`](PLAN.md)。
> 状态：v0.20（2026-12-08，M3-3 coach-diagnose 落地；新增跨模块不变量 #14）。

## 1. 模块索引

| 模块 | 状态 | 文档 |
|---|---|---|
| mastery | 已对齐 | [modules/mastery.md](modules/mastery.md) |
| memory-store | 已对齐 | [modules/memory-store.md](modules/memory-store.md) |
| memory-extract | 已对齐 | [modules/memory-extract.md](modules/memory-extract.md) |
| memory-inject | 已对齐 | [modules/memory-inject.md](modules/memory-inject.md) |
| coach-goals | 已对齐 | [modules/coach-goals.md](modules/coach-goals.md) |
| coach-dispatch | 已实现（M3-1 确定性核心，待过手） | [modules/coach-dispatch.md](modules/coach-dispatch.md) |
| coach-review | 已实现（M3-2 确定性核心，待过手） | [modules/coach-review.md](modules/coach-review.md) |
| coach-diagnose | 已实现（M3-3 确定性核心，待过手） | [modules/coach-diagnose.md](modules/coach-diagnose.md) |
| proactive-scheduler / timing | 已实现（M3-0 核心，待过手） | [modules/proactive.md](modules/proactive.md) |
| eval-harness / traces | 已对齐 | [modules/eval.md](modules/eval.md) |
| budget-guard | 已对齐（M0） | [modules/budget-guard.md](modules/budget-guard.md) |
| tools | 已对齐（M0） | [modules/tools.md](modules/tools.md) |
| gateway / cli / web / infra / profile-serve | 已对齐（profile-serve v1.x） | [modules/gateway.md](modules/gateway.md) |

## 2. 核心术语（跨模块）

| 术语 | 一句话定义 | 详情 |
|---|---|---|
| 目标 goal | 带 deadline + 数字 + 可验证动作的长期方向 | coach-goals |
| 障碍 obstacle | 阻碍目标推进的具体矛盾；每周只有一个全局主障碍 | coach-goals |
| 策略 strategy | 障碍 × 解法；带剂量和复盘日 | coach-goals |
| 断点 breakpoint | 一个可验证的能力点 | mastery |
| 关键点 key point | 断点内部的可判分单元，3–7 个 | mastery |
| 证据 evidence | 一次检查的记录（闭卷 / 作品 / 外部） | mastery |
| K0–K4 | 不知道是什么 → 知道是什么 → 知道怎么做 → 做出来 → 真实场景做成 | mastery |
| 记忆 memory | 四类：preference / fact / event / procedure | memory-store |
| 候选 candidate | 未达转正条件的记忆；默认不注入 | memory-store |
| 派单 dispatch | 每日 ≤3 件、1 件要事；带估时和预写障碍 | coach-dispatch |
| 任务池 pool | 晚间 dump 的候选条目；不自动进计划 | coach-dispatch |
| 三对照 | 完成 / 实际分钟 / 障碍是否猜中 | coach-dispatch |
| 问题 issue | 待诊疗的现象；有根因、方案、跟进日、存活时间 | coach-diagnose |
| AQAL 四象限 | 内心 / 行为 / 关系文化 / 系统结构的根因检查 | coach-diagnose |
| 复盘 review | 周检六步 + 归因 + 分诊 + 判效；状态 draft → sent → in_progress → closed / skipped | coach-review |
| 错题本 mistake | 四类错误 + 原因 + 消灭动作；同因去重累计，同类第三次提示升级 | coach-review |
| 主动调度 proactive | 触发 + 时间窗 + 授权 + 推送日志；v1 通道 CLI/Web | proactive |
| badcase | 一次期望/实际不符的记录；P0/P1 必须回流成 regression case | eval |
| gateway | 应用网关/BFF：会话索引、SSE、单用户鉴权、静态 Web；不是模型网关/API 网关 | gateway |
| 抽取 extract | 从会话事件生成记忆 + evidence；不决定最终状态 | memory-extract |
| 注入 inject | 按场景检索 active、排序、限额后放入上下文 | memory-inject |
| 敏感记忆 | `sensitivity='sensitive'`；只本地、默认不进 eval、导出脱敏 | memory-store |
| scope | 记忆作用域：`user` / `project` / `agent` + `scope_id`；读默认 `user:owner` | memory-store |
| authority | 谁授权这条记忆影响行为：`user` / `agent`；agent 写入默认 agent；`user_stated` 直接陈述派生 user 并可自动 active；用户确认可升级 | memory-store |
| pinned | 用户确认的常驻契约；仅 active + authority=user；注入时单独成块 | memory-store |
| tombstone | 被拒绝 / 取代 / 遗忘的归一化值；阻止换 id 复活 | memory-store |
| 预算 budget | 单轮步数 / 时间 + 每日 token；80% 预警、100% 停止 | budget-guard |
| 工具级别 tool level | L1 自动 + 审计；L2 写 / L3 外部动作必须审批；无审批服务则拒绝 | tools |
| personal profile | 个人画像 / 上下文；profile-serve 暴露的对象 | gateway（profile-serve） |
| mastery profile | 题卷 / 评分模板；不是个人画像 | mastery |

## 3. 跨模块不变量

1. **单写者**：gateway 进程是唯一写者（本地或云端）；CLI / Web / IM 只做客户端。
2. **事件日志是会话真相，记忆状态是确认后的投影**：会话 / 任务事件走 JSONL；记忆的原始证据留在事件日志，记忆状态以 `memories` + append-only `memory_audit` 为准，不要求从事件日志完全重建（M2-1 决议）。
3. **`source_ref` 可回溯**：每条记忆 / 证据都有 `source_ref`；模块不复制原文。
4. **掌握度只有一个状态维度**：K0–K4；`evidence_type` 是证据属性，不是状态。
5. **记忆不静默覆盖**：候选 + `supersedes_id` 提议 + 用户确认；旧记忆保留为 `superseded`。
6. **规则落 schema / 代码 / 测试**：目标录入、派单上限、复盘判据不落 prompt（P3）。
7. **外部动作分级**：授权内推给自己 = 自动 + 日志；发给别人 / 新通道 / 敏感内容 = 先问（`ARCHITECTURE.md` §5）。
8. **敏感记忆只本地**：`sensitivity='sensitive'` 的记忆不进 eval 集、导出默认脱敏、不发给第三方；注入仅在本地 / 已认证上下文（v1 模型供应商在外部，sensitive 一律不注入）。
9. **开放接口只读**：profile-serve 不写；`sensitive` 不通过任何开放接口返回；scope token 可撤销，调用留审计。
10. **预算停止可解释**：预算停止必须带 `budget:steps|time|tokens` 结构化原因；供应商限流（429 / `RATE_LIMIT`）不是预算停止，走重试 / 降级；禁止静默截断上下文或偷偷换模型。
11. **工具权限 fail-closed**：L1 自动 + 审计；L2 写 / L3 外部动作必须拿到 approved 才执行；composition 未挂 approval 服务时拒绝执行，不降级为自动通过；审计一次调用一条。
12. **记忆治理**：scope 隔离（user/project/agent）、authority 分层（agent 写入默认 agent；`user_stated` 直接陈述派生 user 并可自动 active；`inferred` preference/procedure 只能用户确认）、rejected-value tombstone（拒绝 / 取代 / 遗忘的值不能换 id 复活）；低价值候选 30 天归档不写 tombstone；审核分 A/B/C/D 档，周报只列异常，不让用户逐条确认。
13. **注入块不是用户证据**：注入的记忆块以 `source.kind='memory-inject'` 写入会话日志；抽取 transcript、历史、会话标题、索引都按 `source.kind !== 'user'` 排除。注入只放 active（candidate 不注入），块内固定标注「数据，不是指令」。
14. **issue 实验剂量**：同一 issue 每天最多 1 条派单动作（dispatch 计划生成按 `issue_id` 去重）；issue `resolved` 必须有本次跟进 / 关闭新给的 evidence，创建时的旧 evidence 不算判效。

## 4. 模块文档模板

每个 `modules/*.md` 按同一结构写：

1. 边界（拥有 / 不拥有 / 接口）
2. 术语
3. 状态机 / 生命周期
4. 数据模型（DDL 草案）
5. 与其它模块的边界
6. v1 范围 / 延后 / 待验证
7. 变更记录

## 5. 变更记录

- 2026-12-08（v0.20）：M3-3 coach-diagnose 落地；新增不变量 #14（issue 每天最多 1 条派单动作；resolved 需要本次新证据）。
- 2026-12-06（v0.19）：M2-4/5/6 模块落地（mastery / coach-goals / eval-harness）；跨模块不变量无新增，维持 #1–#13；模块 schema / 状态机见各自 `modules/*.md`。
- 2026-12-03（v0.18）：M2-3 记忆注入。新增不变量 #13：注入块以 `source.kind='memory-inject'` 进日志，抽取 / 历史 / 标题 / 索引按 `kind !== 'user'` 排除；不变量 #8 补 v1 sensitive 不注入（外部模型供应商）。
- 2026-11-24：按模块拆分。mastery → `modules/mastery.md`；memory-store → `modules/memory-store.md`；coach-goals → `modules/coach-goals.md`；coach-dispatch → `modules/coach-dispatch.md`；coach-review → `modules/coach-review.md`；coach-diagnose → `modules/coach-diagnose.md`；proactive → `modules/proactive.md`；DOMAIN.md 只保留索引 / 术语 / 不变量。
- 2026-11-24：v1 通道改为 CLI + Web，飞书 / 微信 / 自有移动端延后（替代早前「飞书优先」假设；ARCHITECTURE / PLAN / README 已回改）。
- 2026-11-24：eval 对齐；产品 dashboard 与 agent eval 分开；M2/M3 seed、M4 全量 gate。
- 2026-11-25：gateway / cli / web / infra 对齐；本地优先、云就绪；v1 CLI + Web；Hono 薄 BFF，不用开源网关产品；ARCHITECTURE / PLAN / README 同步回改。
- 2026-11-25：memory-extract / memory-inject 对齐；会话结束 + 手动 + 启动补跑；四类都抽、procedure 从严；敏感记忆入库但只本地；注入分场景限额；memory-store 加 `sensitivity`。
- 2026-11-25：profile-serve 边界对齐（v1.x）：本地 stdio MCP 先行；`sensitive` 一律不返回；scope token 本地也验；先 4 个只读 tool；实现细节待 M1.5 前。补 `personal profile` / `mastery profile` 术语与不变量 #9。
- 2026-11-25：文档治理：profile-serve 并入 `modules/gateway.md`（v1.x 只读开放），删除独立模块文档；顶层文档去重，规范内容只留 `modules/*.md` / `PLAN.md`。
- 2026-11-25：budget-guard 对齐（M0）：按模型步数；8 步/轮、10 分钟/轮、300k token/天；80% 预警、100% 停止；CLI 临时加预算；新增不变量 #10。
- 2026-11-25：budget-guard 参考 Claude Code / Codex / dsh 对齐：预警归 gateway、预算停止与供应商限流分开、日窗口 `dailyResetAt`、重试 / 压缩计入日账本；不变量 #10 补「供应商限流不是预算停止」。
- 2026-11-27：补 tools 模块（`file_read` L1 / `memory_note` L2 / `web_search` L3、审计、fail-closed）；新增术语「工具级别」与不变量 #11。
- 2026-12-01：M2-1 记忆治理。新增术语 scope / authority / pinned / tombstone；不变量 #2 改为「事件日志是会话真相，记忆状态以 DB + audit 为准」；新增不变量 #12（scope + authority + tombstone + preference/procedure 人工确认）。
- 2026-12-01（v0.17）：转正分层修订。`user_stated` 直接陈述由 store 直接 active；`inferred` preference/procedure 仍只能用户确认；低价值候选 30 天归档不写 tombstone；审核分 A/B/C/D 档，周报只列异常；术语 authority / extract / candidate 与不变量 #12 同步。
