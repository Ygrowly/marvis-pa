# TASK-2026-12-08 M3-3 coach-diagnose（确定性优先）

> 状态：实现完成，验证通过，待主人过手（2026-12-08）。设计依据：[`../modules/coach-diagnose.md`](../modules/coach-diagnose.md) v0.2。
> 关键路径：issue 生命周期 / AQAL 主矛盾 / 方案池阈值 / 跟进判决属于 `AGENTS.md` 学习协议的关键路径，主人需过手。
> 已拍板（沿用 M3 确定性优先）：先做结构化 issue / 诊断 / 方案 / 实验 / 跟进的确定性核心；模型叙事、自动诊断、向量去重留 M3-3b。

## 目标

`coach-diagnose` v1 的确定性部分：

1. schema v11：`issues` / `issue_solutions`；复用已有 `dispatch_items.issue_id`。
2. issue 去重：规范化标题匹配未终态 issue；命中则 `occurrence_count + 1`、合并 evidence、`>=2` 自动 `is_complex=1`。
3. 生命周期：`open → diagnosing → experimenting → resolved`；`escalated` / `dropped` 终态；`dropped` 任意未终态可达。
4. 诊断：快速分诊 + jy-10 三查 + jy-15 五因；复杂 issue 的 AQAL 四象限 + 单一主矛盾。
5. 方案池：每条方案必须有动作 / 第一步 / 预期 / 成本 / 成功信号 / 失败排除项；卡住 issue ≥5 条，未卡住 ≤3 条。
6. 实验：只选一个方案；进入 `experimenting` 前必须定死 `success_condition`、`dose`、`follow_up_at`。
7. 跟进：`resolved / continue / next_solution / escalate / drop`；`continue` 只一次；`ruled_out` 必须写排除了什么。
8. `issue.*` RPC + `marvis issue` CLI。
9. `issue_schedule` 经 `dispatch.addItem` 生成带 `issue_id` 的池子条目。
10. `issue.due` / `issue.stats`。

## 非目标

- 模型生成诊断叙事 / 自动 AQAL / 自动写方案（M3-3b）。
- 向量去重 / 相似 issue 聚类（v1.x）。
- 内容站推荐方法 / 模板库（v1.x）。
- 自动建 issue（review / dispatch / mastery 的自动建单留后续接线；v1 提供 RPC / CLI）。
- 自动写 goal / strategy / mastery / memory（保持单写者与模块边界）。
- Web 诊疗 UI。

## 已拍板决策（实现层）

| # | 决策 | 选择 |
|---|---|---|
| 1 | 标题去重 | `title_key = trim + collapse whitespace + lowercase`；只匹配 `open / diagnosing / experimenting`；命中则 count+1、last_seen、evidence 合并，不新建 |
| 2 | 复杂标记 | `occurrence_count >= 2` 自动 `is_complex=1`，且不可手动关闭；可在诊断时手动置 1 |
| 3 | 卡住标记 | 用户可手动 `is_stuck=1`；`next_solution` 后累计 `ruled_out >= 2` 自动置 1 |
| 4 | 快速分诊 | `triage` 枚举 `goal / mastery / one_off / fear / leverage / other`；`route` 枚举 `coach_goals / mastery / review / coach_diagnose / professional`；只记录，不自动改其它模块 |
| 5 | 归因 | `attribution.specific/temporary/changeable` 三布尔；`procrastination_cause` 复用 review 的五因 + other；不在诊断阶段强制全 true，留给用户判断 |
| 6 | AQAL | 复杂 issue 进入实验前必须有四象限 `inner / behavior / culture / system`，每格有 cause，且只允许一个 `main` |
| 7 | 方案阈值 | 未卡住最多 3 条方案；卡住进入实验前至少 5 条；方案总数上限 20 |
| 8 | 方案字段 | description / first_step / expected_effect / cost / success_signal / ruled_out_if_fail 六项必填 |
| 9 | 实验 | 只选一个 `trying` 方案；`success_condition` + `dose` + `follow_up_at` 必填；实验期间不改判 |
| 10 | 跟进 | `continue` 最多 1 次；`next_solution` 把旧方案标 `ruled_out` 并写 `result_note`；`resolved` 必须有 evidence |
| 11 | 关闭 | `resolved` 只能从 `experimenting` 关闭且要有 success_condition + evidence；`escalated` / `dropped` 任意未终态可关，必须写 note |
| 12 | 派单 | `issue.schedule` 只在 `experimenting` 时可用；生成 pool 条目，带 issue_id、估时、预写障碍 |
| 13 | stats 口径 | 按 `first_seen` 日期过滤；只返回计数、平均存活天数，不做严重度打分 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件 | 证据 |
|---|---|---|---|---|
| R1 | schema v11 | must | 空库迁移 → 两表存在；v10 旧库升级保留 review / mistake 数据；status / source / solution 约束生效；活动 issue 标题唯一 | 单测 |
| R2 | 创建与去重 | must | 标题空白 / 大小写归一命中未终态 issue → count+1、evidence 合并、`is_complex=1`；终态后可新建；trait 标题拒绝 | 单测 |
| R3 | 生命周期 | must | open → diagnosing → experimenting → resolved；escalated / dropped；终态不可改；非法迁移拒绝 | 单测 |
| R4 | 诊断 | must | 分诊 / 三查 / 五因 / fear / leverage 结构化保存；复杂 issue AQAL 四象限校验（缺格 / 多主矛盾 / 非主矛盾）拒绝 | 单测 |
| R5 | 方案池 | must | 六字段必填；未卡住 >3 条拒绝；卡住 <5 条进入实验拒绝；方案状态机 | 单测 |
| R6 | 实验 | must | 进入实验前 success_condition / dose / follow_up_at 必填；只允许一个 trying；重复 select 拒绝 | 单测 |
| R7 | 跟进 | must | 五种 outcome；continue 只一次；next_solution 写 ruled_out + result_note；resolved 无 evidence 拒绝 | 单测 |
| R8 | 关闭 | must | resolved 只能从 experimenting 且要 evidence；escalated / dropped 要 note；终态拒绝 | 单测 |
| R9 | RPC | must | `issue.*` 未挂载 → 4080；未知 issue → 4084；状态冲突 → 4088；参数非法 → -32602；create 去重标记 | 单测 |
| R10 | CLI | must | `marvis issue create/get/list/diagnose/add-solutions/select/schedule/follow-up/close/due/stats` 走真实 RPC；`--json` 可解析；usage 错误退出 2 | CLI 单测 |
| R11 | 派单接线 | must | `issue.schedule` 生成带 issue_id 的 pool 条目；未实验 / 无当前方案拒绝；dispatch 原有测试不回归 | 单测 |
| R12 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 一个活动 issue 一个 `title_key`；终态 issue 不参与去重。
- `is_complex=1` 不可关闭（`occurrence_count >= 2` 时）。
- `experimenting` 必须同时有 `success_condition`、`current_solution_id`、`follow_up_at`，当前方案必须是 `trying`。
- 卡住 issue 进入实验前方案池 ≥5；未卡住 ≤3。
- 跟进记录 append-only；关闭后不改历史。
- diagnose 只写 issues / issue_solutions 与派单池；不写 goals / mastery / review / memory。
- 敏感内容不进 stats；issue 详情只走显式查询。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | schema v11 + `issue-store`（创建 / 去重 / 生命周期 / 诊断 / 方案 / 实验 / 跟进 / stats） | R1–R8 | 完成 |
| 2 | `issue-rpc` + `marvis issue` CLI | R9、R10 | 完成 |
| 3 | gateway 接线 + `issue.schedule` → dispatch | R11 | 完成 |
| 4 | 文档 + 全量验证 + 独立 review | R12 | 完成 |

## 风险

| 风险 | 对策 |
|---|---|
| 标题启发式拒绝误伤 | 只拒绝少量纯 trait 短语；错误信息给出场景化改写提示；人工可改标题 |
| 复杂 issue 被草率开试 | `is_complex=1` 时强制 AQAL 四象限 + 单一主矛盾 |
| 方案池变成许愿池 | 六字段必填；未卡住 ≤3；卡住 ≥5；实验只选一条 |
| 跟进无限续 | `continue` 只一次；第二次要求 next_solution / escalate / drop |
| issue 动作挤占派单上限 | 复用 dispatch.addItem，仍受每日 ≤3 / 容量约束 |
| 敏感 issue 内容外泄 | stats 只给计数；不写推送摘要；详情只走显式查询 |

## 证据计划

- `pnpm typecheck` / `biome check` / 目标测试 / `pnpm verify:full`。
- 真实 gateway + CLI：create（含去重）→ diagnose → add-solutions → select → schedule → follow-up（continue / next_solution / resolved）→ stats → due。
- 独立 review（fresh context）。

## 证据（2026-12-08）

| 检查 | 命令 / 操作 | 结果 |
|---|---|---|
| 全量 | `pnpm verify:full` | PASS：typecheck / lint / test / build / smoke 全绿；86 files / 837 tests |
| 目标单测 | `pnpm exec vitest run apps/cli/src/issue.test.ts apps/gateway/src/issue-rpc.test.ts apps/gateway/src/issue-store.test.ts apps/gateway/src/db.test.ts` | 4 files / 33 tests PASS |
| 真实链路 | 临时 data / DSH_HOME + 端口 18798 启动 gateway，`marvis issue` CLI 走完整生命周期 | PASS：重复标题 occurrence=2 / is_complex；AQAL 四象限诊断；2 条方案；select；3 次 schedule 后 `dispatch plan-generate` 同一 issue 只入 1 条；估时 2000 → -32602；due 按期 / 逾期；无新 evidence resolve → -32602；continue → next_solution → 二次 select → resolved（新 evidence）；`issue.get` 方案状态 ruled_out + worked；终态再 select 返回 4088；第二个 issue `close dropped`；stats total=2 resolved=1 dropped=1 solutions worked=1 ruled_out=1 |
| 清理 | 停止 gateway、确认 18798 释放、删除临时目录 | 完成 |
| 独立 review | fresh context | 1 Major + 4 Minor；全部已处理（见下） |

## 独立 review 处理

| 级别 | 发现 | 处理 |
|---|---|---|
| Major | 同一 issue 一天内可被派多条（模块 §4.5/§6） | dispatch `generatePlan` 增加 per-issue 去重：同一 `issue_id` 每个计划最多 1 条；补单测 + 真实 gateway 验证 `plan_issue_items=1`；进 DOMAIN 不变量 #14 |
| Minor | stats 用 UTC 日期截断，跨时区漏统计 | stats 查询改 `date(first_seen, 'localtime')`；计龄改本地日期 |
| Minor | `root_causes` 的 null 象限抛 TypeError → 4080；`actionable` 未校验 | 逐项校验对象 + `actionable` 布尔，统一 `IssueValidationError`（-32602）；补断言 |
| Minor | 创建时旧 evidence 可满足 resolved 判效 | `follow_up` / `close` 的 resolved 改为要求本次新 evidence；补单测 + 真实 gateway 验证 -32602 |
| Minor | `estimated_minutes > 1440` 走 dispatch 异常 → 4080 | store 侧限 1–1440，返回 -32602；补单测 + 真实 gateway 验证 |
