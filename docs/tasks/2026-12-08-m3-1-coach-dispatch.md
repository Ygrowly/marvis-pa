# TASK-2026-12-08 M3-1 coach-dispatch（确定性优先）

> 状态：实现 + 单元测试 + 真实 gateway/CLI 完成（2026-12-08）；独立 review 完成（0 Blocker / 1 Major / 若干 Minor，Major 与可编码 Minor 已修复并补回归测试）；待主人过手。设计依据：[`../modules/coach-dispatch.md`](../modules/coach-dispatch.md) v0.2（2026-12-08 补 §12 实现映射）。
> 关键路径：派单属于 `AGENTS.md` 学习协议的关键路径，主人需过手后才能标完成。
> 已拍板（2026-12-08）：先做确定性核心与提案 provider；自然语言 dump 解析 / 模型分类留 M3-1b（M3-1 的 `item_add` 接受结构化字段）。

## 目标

`coach-dispatch` v1 的确定性部分 + proactive 早晚内容方：

1. schema v9：`dispatch_plans` / `dispatch_items`（模块文档 §8 DDL）。
2. 任务池：`item_add/list/update/drop/carryover`；池子与计划分离（`plan_id IS NULL`）。
3. 每日计划：`plan_generate` 确定性选 ≤3 件 + 1 件要事；容量三档；分类上限；估时 / 预写障碍；主障碍快照。
4. 计划状态机：`draft → confirmed → closed`；`plan_get` / `plan_update` / `plan_confirm` / `plan_close` / `plan_overdue`。
5. 三对照：`plan_close` 要求每条最终状态 + 实际分钟 + 障碍命中，写回条目。
6. carryover：missed / partial 条目手动顺延为新的池子条目，`carryover_count+1`、`carryover_of` 指向旧条目；旧条目保持原状态。
7. `dispatch.*` RPC + `marvis dispatch` CLI。
8. 内容方：`morning_plan` 无计划则生成并自动 confirmed，推送提案；`evening_review` 推送未收口计划的三对照提醒。
9. stats：计划数、done/partial/missed、估时/实际合计、障碍命中率、要事完成数。

## 非目标

- 自然语言 dump 解析 / 模型分类 / 具体化改写（M3-1b；本任务 `item_add` 收结构化分类）。
- Web inbox / Web dispatch UI。
- 自动排程、日历、精力预测、自动拆任务、多日视图、重复任务。
- 修改 `coach-goals` / `mastery` 状态；只读主障碍与关联 id。
- `coach-review` / `coach-diagnose` 的叙事与诊疗。

## 已拍板决策（实现层）

| # | 决策 | 选择 |
|---|---|---|
| 1 | 分类来源 | `item_add` 显式 `category`，默认 `other`；`other` 不进计划；自然语言解析延后 M3-1b |
| 2 | 选择优先级 | 主障碍策略 > 其他策略 > issue > 断点 > goal > work > life > learning（兴趣）；同分按 `created_at`、`id` 稳定排序 |
| 3 | 主障碍快照 | 生成计划时读 `obstacles.is_main=1` 的当前主障碍 id 写入 `main_obstacle_id`；同时用它识别「主障碍策略」 |
| 4 | 容量 | low/normal/high = 60/120/180（文档假设）；`capacity_minutes` 显式覆盖；超容量跳过该条目，不硬塞 |
| 5 | 要事 | 优先选已选条目中第一条带 strategy/issue/breakpoint/goal 的；都没有则选第一条；若它属于 life 或无 goal 的 learning，自动写 `most_important_reason='无目标线条目，按优先级选出的要事'` |
| 6 | 计划日期 | `YYYY-MM-DD` 本地日；一天一个计划，`plan_date` 唯一；重复生成 → 4068 |
| 7 | 自动确认 | 早推送内容方生成草案后立即 `confirmPlan`（模块文档 §4）；RPC `plan_generate` 只返回 draft |
| 8 | 条目编辑 | `item_update` 只改池子条目；进入计划后只由 `plan_close` 写结果 |
| 9 | carryover | 只允许 `partial` / `missed`；复制 description / category / 关联 / 估时 / 预写障碍到新池子条目 |
| 10 | 晚间提醒 | 推送 `status='confirmed'` 且 `plan_date <= today` 的所有计划，每条 payload 用 plan id 作 `dedupeSuffix` |
| 11 | 计划更新 | v1 `plan_update` 只改容量字段；条目内容不原地改（避免破坏已确认提案） |
| 12 | 统计口径 | 按 `plan_date` 落在 [from,to] 的计划聚合计入；障碍命中率 = yes / (yes+partial+no)，无样本为 null |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件 | 证据 |
|---|---|---|---|---|
| R1 | schema v9 | must | 空库迁移 → 两张表存在；v8 旧库升级保留数据；plan_id/status 组合约束、日期唯一、容量/枚举 CHECK 生效 | 单测 |
| R2 | 池子 | must | add 默认 other/status pool；list 过滤；update 只改池子；drop → dropped；非法分类 / 超长描述拒绝 | 单测 |
| R3 | 生成计划 | must | 构造池子 → 选 ≤3、恰好 1 要事、分类上限（work≤2/life≤1/learning-interest≤1）、容量不超、项目无 goal/issue 不进、缺估时/障碍不进；无候选 → null；同日重复 → 4068 | 单测 |
| R4 | 计划状态机 | must | generate draft → confirm confirmed → close closed；closed 后 confirm/close 拒绝；overdue 只含 confirmed 且日期 ≤ today | 单测 |
| R5 | 三对照 | must | close 必须覆盖全部条目且状态 final、actual_minutes ≥0、obstacle_hit 合法；缺一条 → 校验错误；结果写回 | 单测 |
| R6 | carryover | must | partial/missed → 新池子条目 count+1、carryover_of=旧 id、旧条目不变；pool/done 拒绝；count≥2 在返回值标记 | 单测 |
| R7 | stats | must | 固定数据 → plan/item 计数、estimate/actual 合计、障碍命中率、要事完成数正确；空范围全 0 / null | 单测 |
| R8 | RPC | must | `dispatch.*` 未挂载 → 4060；未知 id → 4064；状态冲突 → 4068；参数非法 → -32602 | 单测 |
| R9 | CLI | must | `marvis dispatch item-add/item-list/item-carryover/plan-generate/plan-get/plan-confirm/plan-close/stats` 走真实 RPC；`--json` 可解析；usage 错误退出码 2 | CLI 单测 |
| R10 | 早内容方 | must | 无计划 → 生成 + confirmed + 一条 payload（summary ≤500、content_ref=plan id）；无候选 → `[]`（no_content）；已有草案 → 确认后推送；closed 计划不再推 | 单测 |
| R11 | 晚内容方 | must | confirmed 且未收口 → 每条计划一条 payload（dedupeSuffix=plan id）；无 → `[]` | 单测 |
| R12 | 接线 | must | gateway 创建 dispatch repo + 两个 provider 注册到 scheduler；RPC 可达；smoke 不回归 | 单测 / smoke |
| R13 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 一个日期一个计划；`plan_date` 唯一。
- 计划 ≤3 条、恰好 1 条要事；分类上限与容量是应用层校验。
- 计划条目必须有 `estimated_minutes` + `prewritten_obstacle`。
- `project` 必须有 `goal_id` 或 `issue_id`；`other` 不进计划。
- 计划状态只前进：draft → confirmed → closed。
- 完成后不再改条目内容；三对照是唯一写结果的入口。
- 池子条目不因生成计划被删除；未选中仍留在池子。
- 与 coach-goals 只读交互：主障碍快照 + 策略 id 集合，不写 goal/obstacle/strategy。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | schema v9 + `dispatch-store`（池子 / 生成 / 状态机 / 三对照 / carryover / stats） | R1–R7 | 完成（待过手） |
| 2 | `dispatch-rpc` + `marvis dispatch` CLI | R8、R9 | 完成（待过手） |
| 3 | 早 / 晚内容方 + gateway 接线 | R10–R12 | 完成（待过手） |
| 4 | 文档 + 全量验证 | R13 | 完成（review 修正后，待过手） |

## 风险

| 风险 | 对策 |
|---|---|
| 确定性排序把「重要但不紧急」挤掉 | 优先级显式排序可测；M3-1b 接模型后只在候选人内建议，不绕过 schema 上限 |
| 主障碍快照与 coach-goals 不一致 | 生成时快照；早推送前重读？v1 在生成时读一次，文档 §4 的「推送前重读」由 M3-1b 模型提案补 |
| 计划生成后池子条目被 update 破坏一致性 | `item_update` 只允许池子条目（决策 8） |
| 早晚推送重复 | occurrence + dedupe_key；晚间多条用 plan id 作 suffix |
| CLI close 参数复杂 | `--assess <item_id>=<done\|partial\|missed>:<minutes>:<yes\|partial\|no>` 重复传入；解析失败退出 2 |

## 证据

2026-12-08 执行：

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm exec biome check <17 changed files>` | exit 0（`--write` 修格式；删除 2 个未用符号后复跑） |
| `pnpm vitest run <dispatch 4 文件 + bin/protocol/db>` | 7 files / 68 tests pass |
| `pnpm verify:full` | PASS：typecheck / lint / test / build / smoke 全绿；79 files / 773 tests（M3-0 后为 75 / 730）；smoke 启动真实 gateway（含 v9 迁移）通过 |
| 真实 gateway + 真实 CLI | 临时数据目录启动 `tsx apps/gateway/src/index.ts`（PORT=18798，`MARVIS_DATA_DIR` 指向临时目录）→ `dispatch item-add` ×2（work 30m / life 20m）→ `plan-generate --date 2026-12-08 --capacity normal --json` 返回 draft、2 条、恰好 1 条要事 → `plan-confirm` → `plan-close`（partial 10m hit:partial / done 20m hit:yes）→ `dispatch stats` 输出 plans 1、done 1 / partial 1、estimate 50 / actual 30、obstacle hit 0.5、most important 0/1 → `item-carryover` 生成新池子条目（count 1）→ `item-list --status pool` 显示 `carry:1`；进程 stop 后端口释放、临时目录清理 |
| 独立 review | fresh context 只读评审：0 Blocker、1 Major、若干 Minor。Major：晚间 provider 按 `plan_date` 升序 + routine 共享 2/天上限，导致当天计划的晚间三对照被旧逾期计划挤掉。修复：晚间改为倒序（当天优先），并补 scheduler 级集成测试（早消息已读 + 两条未收口计划 → 当天 delivered、旧计划 skipped(frequency)）。可编码 Minor 已修：`plan_update` 只改档位时同步默认分钟数；`item_list` 允许省略 params；provider summary 截断 500；carryover 重复调用拒绝；CLI 先验非法日期 / 分钟数（退出 2）。观察项记录未修：dispatch payload 未自动标敏感（M3-1b 模型分类）；stats 计入范围内 draft（按决策 12 口径） |

覆盖：`dispatch-store.test.ts`（R2–R7）、`dispatch-rpc.test.ts`（R8）、`dispatch-providers.test.ts`（R10/R11）、`apps/cli/src/dispatch.test.ts` + `bin.test.ts`（R9）、`db.test.ts`（v9 新增 / v8→v9 升级 / plan_id-status 组合约束 / 日期唯一 / 枚举）、`protocol.test.ts`（4060/4064/4068）。

NOT RUN：
- 真实模型 / 自然语言 dump 解析 / 模型分类（M3-1b）；
- Web dispatch / inbox UI 与真实浏览器；
- 晚间多条计划在调度器频率上限下的端到端推送（provider 单测覆盖输出，频率扣减在 M3-0 调度器单测覆盖）；
- 主人逐行过手（派单属关键路径）。
