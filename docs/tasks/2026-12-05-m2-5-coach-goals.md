# TASK-2026-12-05 M2-5 coach-goals

> 状态：AI 初稿完成（2026-12-05）；schema v6 + store + RPC + CLI + 测试；63 files / 625 tests、`verify:fast` PASS；独立 review 4 条 Minor 已修复（commit 6d845a1）；主人逐行过手待做。

## 目标

把「目标 → 障碍 → 策略 → 断点」的入口跑通：目标录入校验、最多 3 个 active goal、全局唯一主障碍、策略必须挂障碍、断点通过 `mastery.create_breakpoint` 创建。

## 非目标

- 不做 AI 改写 / 向导对话（prompt 不进 schema；后续 coach 模块再接）。
- 不做 obstacle / strategy 的状态更新（M3 coach-review / dispatch 拥有）。
- 不做 impact / urgency / controllability 打分、多目标组合视图、自动重排主障碍（v1.x）。
- 不改 `mastery` 的断点表；`obstacle_id` 在 `breakpoint_propose` 只做校验，不落库（M3 dispatch 需要时再加列）。
- 不做删除；目标关闭用 status。

## 已拍板决策

| # | 决策 | 选择 |
|---|---|---|
| 1 | schema | v6 新增 `goals` / `obstacles` / `strategies` 三张表 |
| 2 | goal 创建 | 必填 title / deadline / target_metric / verifiable_action；status 默认 draft，可直接 active |
| 3 | active 上限 | 最多 3 个；创建或迁移到 active 时在同一事务内计数 |
| 4 | goal 状态机 | draft→active/paused/abandoned；active→paused/achieved/abandoned；paused→active/achieved/abandoned；achieved/abandoned 终态 |
| 5 | 主障碍 | 全局唯一；选新的先清旧的；`week_start` 默认当前 UTC 周周一 |
| 6 | 策略 | 必须挂同一 goal 的 obstacle；goal 终态或 obstacle resolved/dropped 时拒绝 |
| 7 | 断点 | `coach.breakpoint_propose` 校验 goal/obstacle 后调 `mastery.create_breakpoint`；不新增断点表 |
| 8 | RPC 命名 | `coach.goal_create` / `goal_update` / `goal_list` / `goal_get` / `obstacle_add` / `obstacle_select_main` / `strategy_add` / `breakpoint_propose` / `summary` |
| 9 | summary | 返回 goal + obstacles + strategies；mastery 可用时附带 `mastery.summary(goal_id)` |
| 10 | 时间 | 日期字段 `YYYY-MM-DD`；时间戳 ISO 8601 UTC；store 注入时钟 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | schema v6 | must | 新库迁移到 v6；三张表 + 索引存在；v5 库升级保留旧数据 | 单测 |
| R2 | goal 创建校验 | must | 缺 title/deadline/target_metric/verifiable_action、坏日期、坏 status → 拒绝；合法 → draft | 单测 |
| R3 | active 上限 | must | 已有 3 个 active → 创建/迁移第 4 个拒绝；关闭一个后可再进 | 单测 |
| R4 | goal 状态机 | must | 非法迁移（achieved→active 等）拒绝；合法迁移成功 | 单测 |
| R5 | goal 读写 | must | list 按 status 过滤；get 返回 goal + obstacles + strategies | 单测 |
| R6 | 主障碍 | must | 选第二个主障碍后旧的 is_main=0；全局最多一个；week_start 默认周一 | 单测 |
| R7 | 策略 | must | 跨 goal 的 obstacle 拒绝；resolved/dropped obstacle 拒绝；合法 → proposed | 单测 |
| R8 | 断点提议 | must | 不存在 goal / obstacle 不属该 goal → 拒绝；合法 → mastery 断点落库并带 goal_id | 单测 |
| R9 | RPC / CLI | must | 全链路 create → obstacle → main → strategy → breakpoint → summary 可操作 | 单测 + CLI 测试 |
| R10 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量

- 单写者：只有 gateway 进程写 coach 表；CLI / Web 经 RPC。
- 一个 goal 最多 3 个 active；全局最多一个 is_main=1。
- 策略必须挂同一 goal 的 obstacle；断点仍归 mastery。
- 所有时间存 UTC；日期不带时区。

## 证据

```text
# 目标测试
pnpm --filter @marvis/gateway exec vitest run \
  src/coach-goals-store.test.ts src/coach-goals-rpc.test.ts src/db.test.ts
  → 3 files / 20 tests passed（2026-12-05）

pnpm --filter @marvis/cli exec vitest run src/coach.test.ts
  → 1 file / 5 tests passed（2026-12-05）

# 全量快检
pnpm verify:fast
  → PASS：typecheck / lint / test (63 files / 625 tests) 全部 exit 0（2026-12-05）

# 全量验证
pnpm verify:full
  → PASS：typecheck / lint / test (63 files / 625 tests) / build / smoke 全部 exit 0（2026-12-05）

# 真实 gateway + CLI（临时端口 8799、临时 DB）
marvis coach goal-create ... --status active --json
marvis coach obstacle-add <goal> '有资料但没练' --json
marvis coach obstacle-main <obs> --json
marvis coach strategy-add <goal> <obs> '闭卷讲 + 对照改错' --dose '3 次/周 × 2 周' --review 2026-12-15 --json
marvis coach breakpoint-propose <goal> 'RAG 三段机制' --profile technical --obstacle <obs> --json
marvis coach summary <goal> --json
marvis coach goals --json
marvis coach goal <goal> --json
marvis coach goal-update <goal> --status achieved --json
marvis coach goal-update <goal> --status active --json
  → PASS：goal / obstacle / strategy / breakpoint 全链路；week_start=2026-11-30；
    summary.mastery.total=1；achieved→active 被拒，错误码 4096
```

NOT RUN / 待确认：
- 独立 review：已完成（4 条 Minor，已修复并补终态 / 拒绝路径回归测试，commit 6d845a1）。
- 主人逐行过手：待做（coach 目标状态机属关键路径，按 `AGENTS.md` 需过手）。

