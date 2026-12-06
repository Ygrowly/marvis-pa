# coach-goals（目标与障碍）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；方法论见 [`../METHODS.md`](../METHODS.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.2（2026-12-05）。schema v6 + store / RPC / CLI 已实现（`coach.*` + `marvis coach`）；断点提议委托 `mastery.create_breakpoint`，`obstacle_id` 只校验不落库；目标状态机与 active 上限已测试。

## 1. 边界

**拥有**：
- 目标（goal）：deadline + 数字 + 可验证动作；
- 障碍（obstacle）：阻碍目标推进的具体矛盾；全局每周一个主障碍；
- 策略（strategy）：障碍 × 解法 + 剂量 + 复盘日；
- 目标录入向导、现状盘点、断点标题 + profile 选择（调 `mastery.create_breakpoint`）。

**不拥有**：
- 断点证据（`mastery`）；
- 每日派单（`coach-dispatch`）；
- 周检叙事（`coach-review`）；
- 问题诊疗（`coach-diagnose`）；
- 记忆（`memory-store`）；
- 调度（`proactive-scheduler`）。

**接口**：`goal_create` / `goal_update` / `goal_list` / `goal_get` / `obstacle_add` / `obstacle_select_main` / `strategy_add` / `breakpoint_propose` / `summary`。

## 2. 目标录入协议

### 2.1 必填字段（schema 校验）

| 字段 | 要求 | 例子 |
|---|---|---|
| `deadline` | 日期 | 2026-12-31 |
| `target_metric` | 数字 / 可判定指标 | 10 次无脚本对话，录音自评 ≥4/5 |
| `verifiable_action` | 到期时做什么来证明 | 完成 10 次对话 + 提交录音自评 |
| `identity` | 做到后我成为什么人 | 一个能开口讲的人 |
| `anti_vision` | 不改变的代价，写具体 | 面试继续卡在「讲不清」 |
| `current_state` | 现状盘点 JSON | 掌握度 / 可用专注小时 / 历史执行率 |

- 「学完 / 掌握 / 提升」不硬拒；触发改写提示，最终判据是 schema。
- 没有 `deadline` / `target_metric` / `verifiable_action` 三者，不能进 `active`。

### 2.2 向导顺序（矛盾论助手的三阶段）

1. **信息获取**：目标、现状、资源、最坏后果；问完显式确认「信息够了吗」。
2. **锁定主障碍**：从 3–5 条障碍里选一个**全局主障碍**；你确认后才继续。
3. **定向破局**：断点 3–7 个 → 策略 2–3 条（带剂量 + 复盘日）→ 确认 → `active`。

## 3. 断点拆解

断点 = 能力，不是知识点清单，也不是每日动作。

1. 从 `verifiable_action` 写出「到期时我必须能做什么」。
2. 对着主障碍问：「要解决它，我必须会哪几件事？」
3. 只保留主障碍关键路径上的，3–7 个；不在关键路径上的放「以后再说」。
4. 每个断点：标题（可验证能力）+ profile + required K 阶段 + 服务的 `obstacle_id`。
5. 你确认后，调 `mastery.create_breakpoint`；mastery 再抽关键点。

方法出处：
- 主矛盾过滤：矛盾论（`METHODS.md` §1.2）；
- 从终点反推能力：逆向设计（backward design，`METHODS.md` §1.7）；
- 障碍 × 解法：jy-7（`METHODS.md` §1.1）；
- 证据优先 / 单矛盾 / 物理动作：外部提示词参考（Shadow Chief of Staff / 矛盾论助手，云舒 & Gemini3pro）——只借用提问与证据纪律，不作为产品规则；
- 3–7 个：启发式，标「假设，待验证」；验证方式是第一轮闭卷通过率 / 返工率。

## 4. 数据模型（3 张表）

```sql
goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  deadline TEXT NOT NULL,
  target_metric TEXT NOT NULL,
  verifiable_action TEXT NOT NULL,
  identity TEXT,
  anti_vision TEXT,
  current_state_json TEXT,
  status TEXT NOT NULL DEFAULT 'draft', -- draft/active/paused/achieved/abandoned
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

obstacles (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  description TEXT NOT NULL,
  is_main INTEGER NOT NULL DEFAULT 0,   -- 全局每周只有一个 1
  week_start TEXT,
  status TEXT NOT NULL DEFAULT 'open',  -- open/working/resolved/dropped
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

strategies (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  obstacle_id TEXT NOT NULL,
  description TEXT NOT NULL,
  dose TEXT,                            -- 频率×周期，例：3 次/周 × 2 周
  start_date TEXT,
  review_date TEXT,                     -- jy-18 最小周期
  status TEXT NOT NULL DEFAULT 'proposed', -- proposed/active/paused/done/invalid
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

约束：
- 最多 3 个 `active` goal。
- `is_main=1` 全局唯一；设新的前先清旧的。
- 策略必须挂 `obstacle_id`；挂不上 = 无用功，拒绝。
- 断点不另建表；`mastery.breakpoints.goal_id` 已挂。

### 4.1 已实现（schema v6）

- 迁移：`goals` / `obstacles` / `strategies` 三张表 + `goals_status_updated`、`obstacles_goal_status`、`strategies_goal_status`、`strategies_obstacle_status`、`obstacles_one_main` 索引。
- goal 创建必填 `title` / `deadline` / `target_metric` / `verifiable_action`；status 默认 `draft`，可在创建时直接 `active`。
- 状态机：

| from | 允许到 |
|---|---|
| `draft` | `active` / `paused` / `abandoned` |
| `active` | `paused` / `achieved` / `abandoned` |
| `paused` | `active` / `achieved` / `abandoned` |
| `achieved` / `abandoned` | 终态，不可再改 |

- `obstacle_select_main` 在事务里先清旧 `is_main` 再设新；`week_start` 缺省为当前 UTC 周周一。
- `strategy_add` 校验 obstacle 属于同一 goal 且未 `resolved` / `dropped`。
- `breakpoint_propose` 校验 goal 非终态、obstacle 属于该 goal 且未 `resolved` / `dropped`，再调 `mastery.create_breakpoint`；v1 不把 `obstacle_id` 落到 `breakpoints`（M3 dispatch 需要时再加列）。
- RPC：`coach.goal_create` / `coach.goal_update` / `coach.goal_list` / `coach.goal_get` / `coach.obstacle_add` / `coach.obstacle_select_main` / `coach.strategy_add` / `coach.breakpoint_propose` / `coach.summary`；CLI：`marvis coach ...`。
- `coach.summary` 返回 goal + obstacles + strategies；mastery 可用时附带 `mastery.summary(goal_id)`。

## 5. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `mastery` | 创建断点标题 + profile；证据归 mastery |
| `coach-dispatch` | 读 `active` strategies，生成每日 ≤3 件派单；不改 goal/obstacle |
| `coach-review` | 读 goals/obstacles/strategies；可改 obstacle 状态/主障碍；不改 goal 定义 |
| `coach-diagnose` | 处理 issue，不建 goal；issue 与 goal 是两条线 |
| `memory-store` | 存「关于目标的事实」；goal 实体在本文 |
| `proactive-scheduler` | 定时触发 review/dispatch；不写 goal |

## 6. v1 范围与延后

**v1 做**：3 张表；目标录入向导；schema 校验；全局主障碍；断点 3–7；策略 2–3 + 剂量/复盘日。

**v1.x 延后**：impact/urgency/controllability 打分；多目标组合视图；1-day reset；目标模板市场；自动重排主障碍。

**待验证（假设）**：
- 3 个 active goal 上限是否合适；
- 3–7 个断点是否够；
- 全局唯一主障碍是否够用。

## 7. 示例

```
目标：12/31 前能闭卷讲清 RAG，并在项目里用一次。
主障碍：有资料但没练，输出虚。
断点：RAG 三段机制（K2）/ 召回重排取舍（K2）/ 幻觉控制（K2）/ 最小 demo（K3）/ 面试讲项目（K4）。
策略：每个断点闭卷讲 + 对照改错 + 小 demo；3 次/周 × 2 周；复盘日 12/15。
派单（下游）：明天 25 分钟，闭卷写三句话再对照资料改错。
```

## 8. 变更记录

- 2026-11-24：coach-goals 对齐。决定：schema 校验 + 关键词触发改写；最多 3 个 active goal；全局一个主障碍；3 张表；断点=能力、策略=练法、派单=动作；不引入 impact/urgency 打分。
- 2026-12-05（v0.2）：schema v6 + store / RPC / CLI 实现。决定：goal 创建即要求四个必填字段；状态机终态不可改；主障碍全局唯一且在事务内切换；`strategy_add` 强制同 goal；`breakpoint_propose` 委托 mastery，v1 不落 `obstacle_id`。
