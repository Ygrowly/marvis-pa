# TASK-2026-12-08 M3-2 coach-review（确定性优先）

> 状态：实现 + 单元测试 + 真实 gateway/CLI + 独立 review 完成（2026-12-08）；独立 review 无 Blocker / Major，5 条 Minor 已修复并补回归；`verify:full` PASS（83 files / 813 tests）；待主人过手。设计依据：[`../modules/coach-review.md`](../modules/coach-review.md) v0.2（2026-12-08 补 §12 实现映射）。
> 关键路径：周检六步 / 阈值判效 / 错题本属于 `AGENTS.md` 学习协议的关键路径，主人需过手。
> 已拍板（2026-12-08）：先做确定性核心（数据汇总 + 状态机 + 校验 + 错题本 + 周检内容方）；模型叙事、自动归因改写、issue 自动建单留 M3-2b。

## 目标

`coach-review` v1 的确定性部分 + `weekly_review` 内容方：

1. schema v10：`reviews` / `mistakes`（模块文档 §8 DDL，补 `skip_reason` / `cause_key` 两列）。
2. 周窗口：上周六 → 本周五；默认窗口 = 最近一个完整窗口。
3. `review_prepare`：汇总 active goals / 主障碍 / active strategies、dispatch 周统计、mastery 摘要、错题本统计、阈值检查、source refs，生成 draft；同一 `week_start` 幂等。
4. 状态机：`draft → sent → in_progress → closed`；`skip` 留原因；closed/skipped 不可改。
5. `review_update`：时间四格自报、wins、0–3 条错（三查 + 拖延五因 + 下一动作）、solutions、阈值判定、下周主障碍提议。
6. `review_close` 六步校验：错 ≤3 且三查全过 + 有下一动作 + 有拖延归因；无 `proposed` 解法；行为改动 ≤1 条；阈值检查无未判项；主障碍 id 存在。
7. 错题本：`mistake_add/update/list`，按规范化 `cause_key` 去重，`occurrence_count` / `last_seen` 更新；≥3 提示升级。
8. `review.*` RPC + `marvis review` CLI。
9. 内容方：`weekly_review` 周六 09:00 prepare + send 一条摘要，closed/skipped 不推。
10. `review.due` / `review.stats`。

## 非目标

- 模型叙事 / 自动写周报 / 自动改写归因（M3-2b）。
- 自动建 issue / AQAL 根因分析（`coach-diagnose`，M3-3）。
- 自动改 `coach-goals`：`next_main_obstacle_id` 只做提议与存在性校验，不写 `is_main`。
- 自动升级错题规则（v1 手动标 `upgraded` + 填 ref）。
- 日历 / 全量时间追踪 / 趋势图。
- Web 周检 UI。

## 已拍板决策（实现层）

| # | 决策 | 选择 |
|---|---|---|
| 1 | 周窗口 | 上周六 00:00 → 本周五 23:59；`week_start` 必须是周六；`week_end = week_start + 6` |
| 2 | 默认窗口 | 最近一个已完整结束的窗口：`mostRecentSaturday(today - 7d)`；周六 09:00 触发时即上一周；显式 `week_start` 也必须是已完整结束的窗口 |
| 3 | prepare 幂等 | 同一 `week_start` 已存在则直接返回，不重算快照 |
| 4 | 阈值状态 | prepare：`start_date` 缺失或 <7 天 → `not_due`；≥7 天 → `due`（待判定）；update 判定 `valid` / `invalid` / `not_due`（剂量不足，注明 `dose_incomplete`）；close 不允许残留 `due` |
| 5 | 时间四格 | prepare 默认 `{source:'unavailable'}`；自报必须四格齐全（≥0，≤168h），`investment_days_90plus` 0–7 可选；不编数字 |
| 6 | 错题去重 | `cause_key = trim + collapse whitespace + lowercase`；只在 `status='open'` 内去重；命中则 count+1、last_seen 更新、只补空字段（不覆盖已有值） |
| 7 | 归因 | 每条错存 `attribution.specific/temporary/changeable` 布尔 + `procrastination_cause`（五因 + other）+ `next_action`；close 要求全过且非空 |
| 8 | 解法 | kind `strategy_change/obstacle_change/other`；status `proposed/confirmed/rejected/backlog`；close 禁 `proposed`，`confirmed` 的 behavior change ≤1 |
| 9 | 状态迁移 | update 从 draft/sent 进入 in_progress；send 对 sent/in_progress 幂等；skip 记 `skip_reason`，不写 `closed_at` |
| 10 | 内容方 | 周六 09:00 一次 prepare + send（沿用 M3-0 的实现简化）；摘要只给窗口 / 目标数 / 未消灭错题数，不复制错题细节 |
| 11 | 主障碍提议 | 只校验 obstacle 存在；不写 `obstacles.is_main`；下轮由 coach-goals 确认 |
| 12 | 转诊 | 错条目可标 `route_to_diagnose`；v1 只记录，不建 issue |
| 13 | stats 口径 | 按 `week_start` 落在 [from,to]；只返回原始计数与 closed_rate，不做推断 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件 | 证据 |
|---|---|---|---|---|
| R1 | schema v10 | must | 空库迁移 → 两表存在；v9 旧库升级保留数据；status / type / count 约束生效；`week_start` 唯一 | 单测 |
| R2 | 周窗口 | must | 任意日期 → 最近完整周六窗口；显式非周六 / 非法日期拒绝；week_end = +6 | 单测 |
| R3 | prepare 汇总 | must | 构造 goals / obstacles / strategies / dispatch / mastery / mistakes → 快照、周统计、阈值检查、source refs 正确；重复 prepare 返回同一 id | 单测 |
| R4 | 状态机 | must | prepare draft → send sent → update in_progress → close closed；sent/in_progress 重复 send 幂等；closed/skipped 后 update/close/skip 拒绝；skip 需原因 | 单测 |
| R5 | update 校验 | must | 四格小时数、90min 天数、errors 结构 / 上限 3、solutions 枚举、阈值判定只接受已知且到期的策略、主障碍必须存在；非法 patch 拒绝 | 单测 |
| R6 | close 六步 | must | 缺三查 / 缺 next_action / 缺拖延原因 / >3 错 / 留 proposed / 行为改动 >1 / 残留 due → 拒绝；合法数据 → closed + closed_at | 单测 |
| R7 | 错题本 | must | add 去重（大小写 / 空白归一）、count+1、last_seen 更新；list 过滤；update 状态 / 消灭动作 / upgraded ref；eliminated / upgraded 前置条件 | 单测 |
| R8 | RPC | must | `review.*` 未挂载 → 4070；未知 id → 4074；状态冲突 → 4078；参数非法 → -32602；get 支持 id / week 二选一 | 单测 |
| R9 | CLI | must | `marvis review prepare/get/send/update/close/skip/due/stats/mistake-*` 走真实 RPC；`--json` 可解析；usage 错误退出 2 | CLI 单测 |
| R10 | 周检内容方 | must | 无 review → prepare + send + 1 条 payload（content_ref=review id）；draft → send 后推送；sent/in_progress → 推送；closed/skipped → `[]`；窗口正确 | 单测 |
| R11 | 接线 | must | gateway 创建 review repo + `weekly_review` provider 注册；RPC 可达；smoke 不回归 | 单测 / smoke |
| R12 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 一个 `week_start` 一个 review；窗口固定 7 天且周六起。
- 快照（goals / stats / threshold / source refs）在 prepare 时冻结，不随后续数据重算。
- 六步可以某步为空，但不能跳过校验：close 只看结构化字段是否满足规则。
- closed / skipped 后记录不可改；纠正留下次 review。
- 错题同一原因只更新次数，不新增行；`occurrence_count >= 3` 只提示，不拒绝。
- review 不写 goals / obstacles / strategies / dispatch / mastery；只读 + 写自己的两张表。
- 敏感内容不进入 payload 摘要；错题细节只在 RPC / CLI 内可见。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | schema v10 + `review-store`（窗口 / prepare / 状态机 / 校验 / 错题本 / stats） | R1–R7 | 完成（待过手） |
| 2 | `review-rpc` + `marvis review` CLI | R8、R9 | 完成（待过手） |
| 3 | `weekly_review` 内容方 + gateway 接线 | R10、R11 | 完成（待过手） |
| 4 | 文档 + 全量验证 + 独立 review | R12 | 完成（独立 review 无 Blocker / Major；5 条 Minor 已修复并补回归） |

## 风险

| 风险 | 对策 |
|---|---|
| 阈值检查没有 dose 完成数据 | prepare 只判日历门槛；`due` 为用户待判；剂量不足由用户判 `not_due(dose_incomplete)`；不伪造剂量完成 |
| 用户误以为 close 自动改主障碍 | close 只存 `next_main_obstacle_id` 提议；文档 / CLI 明确 |
| 错题去重误合并 | 只在 open 内按规范化 cause 精确匹配；跨 type 同 cause 合并，type 取首次记录；命中只补空字段；展示 deduplicated 标记 |
| 周检摘要含敏感细节 | 摘要只给计数；细节留在 review 查询接口 |
| 周窗口跨时区 | 全部用本地日期键；与 dispatch / proactive 一致 |

## 独立 review（2026-12-08）

fresh-context 评审结论：无 Blocker、无 Major；5 条 Minor 已修复并补回归测试。

| # | 问题 | 修复 |
|---|---|---|
| M1 | 跨 type 同 cause 去重与任务卡风险表冲突 | 明确 cause 为身份：跨 type 合并，type 取首次记录；风险表同步 |
| M2 | `mistake_update` 只在 patch 带 status 时校验不变量 | 按补丁生效后的 status / action / ref 校验；重开时检查 open cause 唯一 |
| M3 | `next_main_obstacle_id` 非字符串落 4070 | RPC 类型校验 + store 防线，返回 -32602 |
| M4 | `review.get --id` 未命中提示按 week 处理 | 按 id 未命中返回 4074；CLI 文案区分 id / week |
| M5 | 去重覆盖非空字段 | 改为只补空字段，不覆盖已有值 |

另修：`overdue` 改为周一才开始（周六 / 周日按时）；`coach-review.md` §2 / §9 与 `proactive.md` 的 prepare 时间统一为 09:00 一次 prepare+send。

## 证据计划

- `pnpm typecheck` / `biome check` / 目标测试 / `pnpm verify:full`。
- 真实 gateway + CLI：prepare → update（四格 + 1 条错 + 解法 + 阈值判定）→ close → stats → mistake-add ×2（验证去重）。
- 独立 review（fresh context）。

## 证据

2026-12-08 执行：

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm exec biome check apps/cli/src apps/gateway/src packages/shared/src` | 210 files / 0 fixes；期间用 `--write` 修格式并删 1 个未用变量；review 修复后对 6 个改动源文件再跑 `--write`，二次 check 干净 |
| `pnpm vitest run <review 3 + db + cli review/bin + protocol>` | 7 files / 68 tests pass（修复前 64；新增跨 type 去重、空字段补写、生效状态校验、CLI get 文案 4 例） |
| `pnpm verify:full` | PASS：typecheck / lint / test / build / smoke 全绿；83 files / 813 tests（M3-1 后为 79 / 773，修复前 809）；smoke 启动真实 gateway（含 v10 迁移）通过 |
| 真实 gateway + CLI | `tsx apps/gateway/src/index.ts`（PORT=18797，临时 `MARVIS_DATA_DIR`）→ `review prepare --week 2026-11-28 --json` 返回 draft（窗口 11-28..12-04，已完整结束）→ `review update --file patch.json`（四格自报 + 1 win + 1 错（三查全 true / self_deception / next_action）+ 1 confirmed strategy_change）→ status in_progress → `review close` → closed + closed_at → `review stats --from 2026-11-01 --to 2026-12-08` reviews 1 / closed 1 → 错题本：同一原因 `Entry chose simple task` vs `entry   chose SIMPLE task` → 同一 id、count 2、`deduplicated=true`、action 补写 → `review prepare --week 2026-11-21` + `review skip --reason 家庭事务` → skipped → `review due --date 2026-12-08` 空；进程 stop 后端口释放、临时目录清理 |
| 修复后真实 gateway + CLI 复验 | PORT=18798，临时 `MARVIS_DATA_DIR`：`prepare --week 2026-11-28` → draft；`review get --id missing` → exit 1 / `gateway error (4074): review not found: missing`；`review update <id> --patch '{"next_main_obstacle_id":true}'` → exit 1 / `gateway error (-32602): Invalid params`；跨 type 同 cause 加错 → `type=careless`、`action=Action A`、`label=label A`、`count=2`、`deduplicated=true`；eliminated 后新增同 cause open 行再重开旧行 → exit 1 / `another open mistake already uses this cause`；清空 eliminated 动作 → exit 1 / `eliminated mistakes need an elimination_action`。另在 PORT=18799 复验 `elimination_action:""` → exit 1 / `gateway error (-32602): Invalid params`。清理：结束监听进程后端口释放，临时目录删除 |
| 独立 review | fresh-context：无 Blocker / Major，5 条 Minor；评审自跑 targeted 7 files / 64 tests（修复前）、根 `tsc`、6 个改动源文件 `biome check` 均通过；`pnpm verify:full` / 真实 gateway 评审未复跑（作者修复后已复跑） |
| 真实启动发现并修复 | 无 `MARVIS_PROACTIVE_TICK_MS` 时 gateway 启动即抛 `ReferenceError: Cannot access 'DEFAULT_PROACTIVE_TICK_MS' before initialization`（M3-0 遗留 TDZ；smoke 未覆盖 index 启动默认路径）。修复：常量声明移到 scheduler 初始化之前，真实 gateway 再启动通过 |

覆盖：`review-store.test.ts`（R1–R7：窗口 / prepare / 状态机 / update / close / 错题本 / stats）、`review-rpc.test.ts`（R8）、`review-providers.test.ts`（R10 + scheduler 集成）、`apps/cli/src/review.test.ts` + `bin.test.ts`（R9）、`db.test.ts`（v10 新增 / v9→v10 升级 / 约束）、`protocol.test.ts`（4070/4074/4078）。

NOT RUN：
- 独立 review 未复跑 `verify:full` / 真实 gateway（评审报告如实标注；作者修复后已复跑）；
- 修复后未重跑完整六步 close 主流程（仅复验修复点；完整流程证据见上表）；
- M3-2b：模型叙事、自动归因改写、自动周报；
- Web 周检 UI 与真实浏览器；
- 真实周六 09:00 调度器触发（provider 与 scheduler 集成单测覆盖输出 / 投递，未等真实时钟）；
- 自动建 issue / AQAL 诊疗（M3-3 `coach-diagnose`）；
- 主人逐行过手（周检属关键路径）。
