# coach-dispatch（每日派单）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；方法论见 [`../METHODS.md`](../METHODS.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.2（2026-11-24，增加 issue_id 对接）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 晚间任务池（自然语言 / 编号清单 → 候选条目）；
- 每日全局计划（≤3 件，恰好 1 件要事）；
- 估时、预写障碍；
- 晚上三对照（完成 / 实际分钟 / 障碍是否猜中）；
- carryover 标记与派单统计。

**不拥有**：
- 目标 / 障碍 / 策略定义（`coach-goals`）；
- 断点证据（`mastery`）；
- 周检叙事（`coach-review`）；
- 问题诊疗（`coach-diagnose`）；
- 推送通道（v1 走 gateway / CLI / Web；IM v1.x）；
- 调度触发（`proactive-scheduler`）。

**接口**：
- `inbox_add(text, source, date)`：晚间 dump，解析成池子条目；
- `inbox_list(status)`：池子；
- `plan_generate(date, capacity?)`：从池子 + 目标状态生成草案；
- `plan_confirm(plan_id)` / `plan_update(plan_id, patch)`；
- `plan_get(date)` / `overdue_plans()`；
- `item_update(item_id, patch)`：完成 / 实际分钟 / 障碍；
- `item_carryover(item_id)`：用户标注「明天继续」；
- `plan_close(plan_id)`：晚上三对照收口；
- `stats(range)`。

## 2. 池子与计划分离

晚间 dump 不是计划，是**任务池**。用户可能一次写 6 件，横跨实习、项目、生活、时事；直接派 6 件会毁掉「≤3 件 + 1 件要事」。

- 池子条目：`dispatch_items.plan_id IS NULL`，`status='pool'`；允许未分类、超量、只有一句话。
- 计划条目：`plan_id` 非空，`status` 为 `pending/done/partial/missed`；只放当天选中的 ≤3 件。
- 早上推送的是**提案**：从池子里选 ≤3 件 + 1 件要事，说明为什么选它；其余留在池子。
- 未选中的条目不会自动排到明天；用户可以说「明天继续」或让 agent 排。

例子（用户原清单）：

```
晚上 dump（6 件）：
1. 居住搞定
2. langfuse web 字段研究，和 optl 关联
3. langfuse 本地观测 agent
4. pa 几个模块敲定
5. 黄仁勋回归分析
6. 包装

agent 分类 + 具体化：
1 life    → 给中介发消息，确认本周 2 个看房时间（20min）
2 work    → 输出 langfuse web 字段清单 + optl 关联点（40min）
3 work    → 依赖 2 的字段结论，放池子
4 project → 列 3 个 PA 模块边界方案，选 1 个，写 5 行理由（60min）
5 learning（无 goal，兴趣/时事）→ 放池子，明天可排 30min
6 project → 把 PA 项目写进简历，产出 3 条 bullet；等 4 完成

早上提案（capacity=normal，120 分钟）：
要事：4. PA 模块边界（60min，预写障碍：模块边界又发散）
work：2. langfuse 字段研究（40min，预写障碍：字段定义找不到 owner）
life：1. 居住搞定（20min，预写障碍：房东/中介不回消息）
池子：3（依赖 2）、5（兴趣，明天可排）、6（等 4 完成）
```

- 3 不放进明天，是因为它依赖 2 的字段结论；不是「不重要」。
- 5 如果是工作/学习而不是兴趣，分类改成 `work` 或挂 goal；不确定就先留池子问一句。
- 6 的「包装」太虚，agent 在池子里改写成「把 PA 项目写进简历，产出 3 条 bullet」再排。

## 3. 分类与进计划规则

| category | 含义 | 例子 | 进计划的要求 |
|---|---|---|---|
| `work` | 实习 / 工作交付 | langfuse 字段研究、本地观测 agent | 具体交付物；可无 goal；每天 ≤2 |
| `life` | 生活必需 | 居住搞定 | 具体动作；可无 goal；每天 ≤1 |
| `project` | 自己的项目 / 简历 | PA 模块敲定、简历包装 | 必须挂 `goal_id` 或 `issue_id` |
| `learning` | 学习 / 时事 / 兴趣 | 黄仁勋回归分析 | 有 goal / issue 就挂；都没有的每天 ≤1，且不默认当要事 |
| `other` | 未分类 | — | 留在池子，分类后才进计划 |

- `project` 没有 goal 也没有 issue → 不进计划；agent 问「这属于哪个目标/哪个 issue？都没有就先放池子」。
- `issue_id` 来自 `coach-diagnose`；issue 实验动作可以没有 goal，但仍占当天 ≤3 的一个名额。
- `work` / `life` 是维护条目，可以没有 goal，但必须写成具体动作，并带估时 + 预写障碍。
- `work` ≤2、`life` ≤1 是防止计划退化成待办清单；紧急情况用户可覆盖，并在 `note` 里写原因。
- `learning` 无 goal 的条目（时事/兴趣）每天最多 1 件；它不能默认占据「要事」名额。
- `other` 在 v1 不进计划；它只是池子的默认分类，等 agent/用户分类。

## 4. 每日计划规则

- 一天一个全局计划，≤3 件，恰好 1 件要事。
- 选择优先级：本周主障碍关键路径 > 当前 issue 实验 > 到期断点检查 > 工作交付 > 生活必需 > 兴趣；生活紧急情况可覆盖优先级，但要写原因。
- 每条计划条目必须有 `estimated_minutes` + `prewritten_obstacle`；维护条目也要有预写障碍。
- 估时总和 ≤ 容量上限；超了砍条目，不硬塞。
- 要事默认从 goal-linked 条目（`project` / 有 goal 的 `learning` / 服务主障碍的 `work`）或当前 issue 实验里选；如果用户选 `life` / 兴趣条目当要事，必须填 `most_important_reason`，计划里标注「今日要事不在目标线上」。
- `plan_generate` 只生成 `draft`；早上推送前重读一次主障碍，如果和草案快照不一致就重新提案，不静默用旧快照。
- 早上推送时自动 `confirmed`（用户之前给的常驻授权）；用户回「改」再编辑；未回视为接受。
- 池子条目不会自动进计划；`plan_generate` 只提议，`plan_confirm` 才生效。

## 5. 容量：三档，不要求精确分钟

- `capacity`：`low` / `normal` / `high`，默认 `normal`。
- 默认上限：`low=60`、`normal=120`、`high=180` 分钟（**假设，待验证**）。
- 用户可给精确覆盖 `capacity_minutes`；不给就用档位默认。
- agent 从消息里推断：「今天忙」→ low，「今天有空」→ high；不确定就不问，用 normal。
- 不要求用户每天报可用时间；计划只显示「预计 90 分钟」，不显示倒计时式压力。
- 改容量不自动砍条目；超了让用户选砍哪件，或把某件放回池子。
- 晚上实际分钟累计后，`stats` 展示近 7 天实际总分钟中位数，作为 normal 档的校准参考；v1 只展示，不自动改档。

## 6. 晚上三对照

对每条计划条目：

1. **完成了吗**：`done` / `partial` / `missed`
2. **实际几分钟**：`actual_minutes`
3. **预写障碍猜中了吗**：`obstacle_hit` = `yes` / `partial` / `no`

计划级统计：

- `done_count` / `partial_count` / `missed_count`
- `estimate_total` / `actual_total` / `estimate_error = (actual_total - estimate_total) / estimate_total`
- `obstacle_hit_rate`
- `most_important_done`（布尔）

规则：
- 晚上推送按条目编号问，用户可用自然语言回：「4 完成 70 分钟猜中；2 做了一半 25 分钟没猜中；1 完成 15 分钟猜中」。
- 能从对话推断的就推断；推断不确定的问一句；**不静默标记**。
- 用户不回 → 计划保持 `confirmed`，出现在 `overdue_plans()`；次日早上先问一次「昨天 3 件怎么收口」，不反复催。
- `plan_close` 要求所有计划条目有最终状态；用户明确说「算 missed」才批量标记。
- 结果写回条目；`coach-review` / `coach-diagnose` / `eval-harness` 读这些字段，不重复采集。

## 7. carryover

- miss 不自动顺延。
- 用户标注「明天继续」→ `item_carryover(item_id)`：创建一条新的池子条目，`carryover_count = 旧 + 1`，`carryover_of = 旧 id`；旧条目保持 `missed`。
- 也可以晚上回「2 明天继续」，agent 代为调用。
- `carryover_count >= 2` → 在池子和下次计划提案里标「拆小/换策略」；可同时建 issue（`source_type=dispatch`）交 `coach-diagnose`；不自动删、不自动改策略（改策略归 `coach-goals`）。
- 用户不标注 → 条目留在历史里 `missed`，不静默重现。

## 8. 数据模型（2 张表）

```sql
dispatch_plans (
  id TEXT PRIMARY KEY,
  plan_date TEXT NOT NULL UNIQUE,
  main_obstacle_id TEXT,                    -- 当天全局主障碍快照
  capacity TEXT NOT NULL DEFAULT 'normal',  -- low/normal/high
  capacity_minutes INTEGER,                 -- 空 = 按档位默认
  status TEXT NOT NULL DEFAULT 'draft',     -- draft/confirmed/closed
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
)

dispatch_items (
  id TEXT PRIMARY KEY,
  plan_id TEXT,                             -- NULL = 池子
  description TEXT NOT NULL,
  category TEXT NOT NULL,                   -- work/life/project/learning/other
  goal_id TEXT,
  strategy_id TEXT,
  breakpoint_id TEXT,
  issue_id TEXT,                            -- 来自 coach-diagnose 的 issue 实验
  is_most_important INTEGER NOT NULL DEFAULT 0,
  most_important_reason TEXT,
  estimated_minutes INTEGER,
  prewritten_obstacle TEXT,
  status TEXT NOT NULL DEFAULT 'pool',      -- pool/pending/done/partial/missed/dropped
  actual_minutes INTEGER,
  obstacle_hit TEXT,                        -- yes/partial/no
  carryover_count INTEGER NOT NULL DEFAULT 0,
  carryover_of TEXT,
  source TEXT,                              -- evening_dump/manual/agent/carryover
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

约束：
- `plan_id IS NULL` → `status IN ('pool','dropped')`；`plan_id` 非空 → `status IN ('pending','done','partial','missed')`。
- 每个 plan ≤3 条；`is_most_important=1` 恰好一条。
- 计划条目必须有 `estimated_minutes` + `prewritten_obstacle`。
- 计划条目必须能指认服务对象：`goal_id` / `strategy_id` / `breakpoint_id` / `issue_id` 至少一个；`work` / `life` 维护条目例外。
- 计划条目 `category='project'` 必须有 `goal_id` 或 `issue_id`；`category='learning'` 有 goal 或 issue 则挂，都没有按兴趣条目限 1 件/天。
- 每个 plan `work` ≤2 条、`life` ≤1 条；超限拒绝（应用层校验）。
- `sum(estimated_minutes) ≤ COALESCE(capacity_minutes, CASE capacity WHEN 'low' THEN 60 WHEN 'normal' THEN 120 WHEN 'high' THEN 180 END)`。
- `is_most_important=1` 且 `category='life'` 或（`category='learning'` 且 `goal_id IS NULL` 且 `issue_id IS NULL`）→ `most_important_reason` 必填。
- `carryover_count >= 2` 是提示标记，不拒绝写入。
- 原始晚间 dump 存事件日志；条目只存结构化后的 `description` 和 `source`，不复制全文（不变量 3）。

## 9. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `coach-goals` | 读 active goals / strategies / 主障碍；`plan.main_obstacle_id` 是快照；不改 goal/obstacle/strategy |
| `coach-diagnose` | issue 实验以 `issue_id` 进派单；方案/跟进归 diagnose；dispatch 只记录动作 |
| `mastery` | 读 `due()` 断点，生成检查类派单；证据写回 mastery；不写断点状态 |
| `coach-review` | 读 plan stats / missed / obstacle_hit；周检叙事归 review |
| `coach-diagnose` | miss 的根因诊断归 diagnose；dispatch 只记录现象和预写障碍 |
| `memory-store` | 存偏好/事实；不存每日计划 |
| `proactive-scheduler` | 触发早/晚消息；不写 plan |
| `gateway` | 发送计划 / 收回答；不写 plan |
| `eval-harness` | 读 stats / 条目；算派单命中率、估时误差、障碍命中率 |

## 10. v1 范围与延后

**v1 做**：2 张表；晚间 dump → 池子；分类（work/life/project/learning/other）；每日 ≤3 + 1 要事；三档容量；估时 + 预写障碍；晚上三对照；手动 carryover + 2 次标记；stats。

**v1.x 延后**：日历/时间块集成；自动排程；精力预测；自动拆任务；多日视图；智能重排；重复任务（实习日报等）。

**待验证（假设）**：
- ≤3 件 + 1 件要事是否适合真实一天；
- 60/120/180 三档是否合理；
- `work` ≤2 / `life` ≤1 是否太紧或太松；
- 用户愿意晚上花 2 分钟 dump、早上 30 秒确认；
- carryover 2 次标记能否触发真正的拆小/换策略；
- 「无 goal 的 learning 每天 ≤1」是否会让时事/兴趣被挤掉。

## 11. 示例：从 dump 到三对照

```
晚上 dump：
1. 居住搞定（life）
2. langfuse web 字段研究，和 optl 关联（work）
3. langfuse 本地观测 agent（work）
4. pa 几个模块敲定（project，goal=PA）
5. 黄仁勋回归分析（learning，待确认）
6. 包装（project，goal=求职；待具体化）

agent 分类：
  1 life；2/3 work；4/6 project；5 learning（无 goal，兴趣/时事）
  6 改写成「把 PA 项目写进简历，产出 3 条 bullet」

早上提案（normal，120min）：
  要事：4. PA 模块边界：列 3 个方案，选 1 个，写 5 行理由（60min；预写障碍：模块边界又发散）
  work：2. 输出 langfuse web 字段清单 + optl 关联点（40min；预写障碍：字段定义找不到 owner）
  life：1. 给中介发消息，确认本周 2 个看房时间（20min；预写障碍：中介不回消息）
  池子：3（依赖 2）、5（兴趣，明天可排 30min）、6（等 4 完成）
  理由：4 直接服务本周主障碍（PA 模块边界），所以是要事；2 是实习交付；1 是生活必需。

早上推送：
  「昨晚 6 件，今天建议 3 件：4（要事）/2/1，共 120 分钟；3、5、6 在池子。回『改』调整。」
  用户不回 → confirmed。

晚上三对照：
  4：done，70min，障碍猜中（模块边界确实发散）
  2：partial，25min，障碍没猜中（是权限问题，不是字段定义）
  1：done，15min，障碍猜中（中介拖延）
  → plan closed
  → stats：done 2 件（4、1），partial 1 件（2），missed 0；估时 120 vs 实际 110；障碍命中 2/3
  → 2 的「权限问题」进 coach-diagnose；4 的「模块边界」进 review
  → 2 未完成，用户说「明天继续」→ 新池子条目，carryover_count=1
```

## 12. 实现映射（M3-1，2026-12-08）

> 代码：`apps/gateway/src/dispatch-store.ts` / `dispatch-rpc.ts` / `dispatch-providers.ts`；CLI `apps/cli/src/dispatch.ts`；schema v9。M3-1 走「确定性优先」，自然语言 dump 解析 / 模型分类 / 具体化留 M3-1b。

| 文档项 | 实现 |
|---|---|
| `plan_generate` | 确定性选择：主障碍策略 > 其他策略 > issue > breakpoint > goal > work > life > learning（兴趣）；同分按 `created_at`、`id`；同一 `issue_id` 每天最多 1 条；无候选返回 null（不建计划）；一天一个计划，重复生成 4068 |
| 分类 | RPC / CLI 收显式 `category`，默认 `other`；`other` 不进计划 |
| 容量 | low / normal / high = 60 / 120 / 180；`capacity_minutes` 精确覆盖；超容量跳过该条不硬塞；改容量不自动砍条目；只改档位时分钟数同步到新档默认 |
| 要事 | 已选条目中第一条带 strategy / issue / breakpoint / goal；都没有取第一条；life 或无 goal 的 learning 自动写 `most_important_reason='无目标线条目，按优先级选出的要事'` |
| 计划状态机 | draft → confirmed → closed；confirm 幂等；closed 后 confirm / update / close 拒绝；`plan_update` 只改容量 |
| 三对照 | `plan_close` 必须覆盖全部条目，status / actual_minutes / obstacle_hit 合法；结果写回条目 |
| carryover | 只允许 partial / missed；复制为新池子条目，`carryover_count+1`、`carryover_of=旧 id`；旧条目不变；count ≥2 返回 `flagged`；同一源条目重复调用被拒绝（副本已 dropped 除外），避免重试产生重复任务 |
| 早内容方 | `morning_plan`：无计划 → 生成并立即 confirmed；已有 draft → 确认；closed → 无内容；无候选 → `[]` |
| 晚内容方 | `evening_review`：confirmed 且 `plan_date ≤ today` 的每个计划一条，`dedupeSuffix=plan id`；按 `plan_date` 倒序（当天优先），避免旧逾期计划占掉共享 routine 名额 |
| RPC / CLI | `dispatch.*`；4060 未挂载 / 4064 未知 id / 4068 状态冲突 / -32602 参数；`marvis dispatch ...`（日期 / 分钟数在 CLI 先验，用法错误退出 2） |
| stats | 按 `plan_date ∈ [from,to]` 聚合；障碍命中率 = yes / (yes+partial+no)，无样本为 null |

已知限制：

- 早推送遇到已有 draft 时不重读主障碍重新提案（文档 §4 的「推送前重读」）；M3-1b 模型提案补。
- 自然语言 dump 解析、模型分类、具体化改写不在 M3-1。
- `work ≤2` / `life ≤1` 的紧急覆盖（note 写原因）未实现；M3-1 为严格上限。
- stats 只给总量与障碍命中率，未算「近 7 天实际分钟中位数」校准值；范围内 draft 计划也计入（决策 12 的口径），用于复盘时需注意分母。
- 晚间多条计划共享 routine 2/天频率上限；当天计划倒序优先，旧逾期计划超出名额时记 `skipped(frequency)`，不丢 occurrence。
- dispatch 推送 payload 目前一律 `sensitivity='normal'`；条目若含健康 / 情绪 / 关系等敏感描述，不会自动走 L3 确认（M3-1b 模型分类补）。
- 计划生成只读 coach-goals 的主障碍与策略 id；`issue_id` 只透传，不校验来源模块；计划内同一 `issue_id` 每天最多 1 条（coach-diagnose 的实验剂量纪律）。

## 13. 变更记录

- 2026-11-24：coach-dispatch 对齐。决定：晚间 dump 进池子，池子与计划分离（`plan_id NULL`）；一天一个全局计划 ≤3 件 + 1 要事；分类 work/life/project/learning/other；project 必须挂 goal，work/life 可无 goal 但有每日上限，无 goal 的 learning 按兴趣限 1 件；容量三档 low/normal/high（60/120/180，假设）不要求精确分钟；晚上三对照；miss 不自动顺延，用户标注后重新进池，carry 2 次标记拆小/换策略。
- 2026-11-24：增加 `issue_id`；计划条目链接规则改为 goal/strategy/breakpoint/issue 至少一个（work/life 维护例外）；carry 2 次可建 issue；与 coach-diagnose 对接。
- 2026-12-08：M3-1 实现映射（schema v9 + store / RPC / CLI / 早晚内容方）；确定性选择与自动要事理由落表（§12）。独立 review 后修正：晚间计划倒序（当天优先）避免共享 routine 上限饿死当天三对照；`plan_update` 改档位同步默认分钟数；`item_list` 允许省略 params；provider summary 截断 500；carryover 增加重复调用保护；CLI 先验非法日期 / 分钟数。
- 2026-12-08：M3-3 对接补规则。计划生成对同一 `issue_id` 每天最多选 1 条；池子仍可保留多条候选，未选中的留到后续日期。
