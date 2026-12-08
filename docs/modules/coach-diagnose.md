# coach-diagnose（问题诊疗）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；方法论见 [`../METHODS.md`](../METHODS.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.2（2026-12-08，确定性核心已实现；模型叙事 / 自动诊断留 M3-3b）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- issue（待诊疗的现象）：题面、证据、生命周期、存活时间；
- 诊断：jy-10 三查 / jy-15 五因 / AQAL 四象限 / jy-9 恐惧四格 / jy-12 杠杆；
- 方案池：jy-8 穷尽方案（卡住时 ≥5 条）；
- 实验：成功条件、剂量、跟进日、判效；
- 失败记录「它排除了什么」；
- issue 统计与转诊。

**不拥有**：
- goal / obstacle / strategy 定义（`coach-goals`）；
- 断点证据（`mastery`）；
- 每日派单（`coach-dispatch`）；只通过 `issue_id` 生成派单条目；
- 周检叙事（`coach-review`）；review 建 issue，diagnose 处理；
- 错题本（`coach-review`）；diagnose 可调 `mistake_add`，不拥有；
- 记忆提取（`memory-extract`）；
- 调度与推送（`proactive-scheduler`；v1 投递走 gateway / CLI / Web，IM v1.x）。

**接口**（JSON-RPC `issue.*`）：
- `issue.create(title, source_type, source_ref, evidence_refs[])`；
- `issue.get(id)` / `issue.list(status?, source_type?, limit?)` / `issue.due(date?)`；
- `issue.diagnose(id, patch)`：快速分诊 + 需要的深度诊断；
- `issue.add_solutions(id, solutions[])`；
- `issue.select_solution(id, solution_id, success_condition, follow_up_at, dose)`；
- `issue.schedule(id, estimated_minutes, prewritten_obstacle, description?, category?)`：经 `dispatch.addItem` 生成动作；
- `issue.follow_up(id, outcome, note, evidence_refs[]?, follow_up_at?)`；
- `issue.close(id, outcome, note, evidence_refs[]?)`；
- `issue.stats(from, to)`。

## 2. Issue 的来源与去重

| source_type | 触发 | 例子 |
|---|---|---|
| `review` | 周检圈错转诊；同一错第 2 次 | 「面试一被追问分工就卡」 |
| `dispatch` | carryover ≥2；同一障碍连续 miss；要事连续未做 | 「连续两周要事没动」 |
| `user` | 你直接说「我有个问题」 | 「内推消息零回复」 |
| `mastery` | 同一断点连续 2 次失败 / regressed | 「闭卷检查连续失败」 |

规则：
- 一行题面必须**可观察、具体**；主语是「我这个人 / 性格 / 学校」→ 拒绝，要求改成场景（「面试被追问项目分工时卡壳」）。
- 每条 issue 带 `source_type` + `source_ref` + `evidence_refs_json`；不复制原文。
- **去重**：创建前先搜 open issue 的题面/根因；同一问题 → `occurrence_count + 1`，追加 evidence，不新建。v1 用标题/关键词匹配 + 你确认；向量去重 v1.x。
- **转诊**：如果它其实是 goal / obstacle / strategy → `coach-goals`；是掌握度缺口 → `mastery`；是一次性错误 → 错题本（review）；是健康 / 法律 / 心理问题 → 超出范围，建议找专业帮助。
- issue 不是 goal：没有 deadline / target metric；它有 `success_condition` 和 `follow_up_at`。

## 3. 生命周期

```
open → diagnosing → experimenting → resolved
                                 → escalated
任意状态 → dropped
```

- `open`：已创建，未诊断。
- `diagnosing`：快速分诊 / 深度诊断中。
- `experimenting`：已定 `success_condition`、选了一个方案、设了 `follow_up_at`。
- `resolved`：成功条件满足，有证据。
- `escalated`：转 goal / strategy / 更深诊断；note 写转去哪。
- `dropped`：不值得 / 超范围 / 无法复现；必须写原因。
- `survival_days = first_seen → resolved_at（或 now）`；只用于排序，不做严重度打分。
- `occurrence_count` 在复发时 +1，`last_seen` 更新；≥2 自动标 `is_complex=1`（不可关闭；额外复杂因素可手动置 1）。

## 4. 诊断协议

### 4.1 题面

- 一行，可观察，有场景；不写 trait。
- 附：发生过几次、最近一次、已试过什么、证据在哪。
- 成功条件先不写；等诊断完、开实验前再定死。

### 4.2 快速分诊

按顺序问：
1. 它是 goal / obstacle / strategy 问题吗？→ `coach-goals`。
2. 它是掌握度缺口吗？→ `mastery`（断点 / K 阶段）。
3. 它是一次性错误吗？→ 错题本（review）。
4. 它是恐惧驱动的吗？→ jy-9 四格账。
5. 它是重复手工劳动吗？→ jy-12 杠杆（谁能替我搞定）。
6. 否则 → jy-10 三查 + jy-15 五因。

### 4.3 深度诊断（只在复杂/重复时）

条件：`occurrence_count >= 2`，或原因涉及信念 / 关系 / 环境 / 制度 → `is_complex=1`。

AQAL 四象限，每格至少问一句：

| 象限 | 问什么 | 输出 |
|---|---|---|
| 内心 | 我相信什么 / 怕什么 / 我把自己当成什么人？ | 信念 / 情绪 / 身份叙事 |
| 行为 | 我实际做了什么 / 没做什么 / 缺什么能力？ | 动作 / 技能缺口 |
| 关系文化 | 谁在强化或阻碍？什么期待 / 比较？ | 关系 / 环境因素 |
| 系统结构 | 什么制度 / 趋势 / 激励 / 约束？ | 结构因素 |

- 四格都要问，防单一象限归因；但**只选一个主矛盾**（矛盾论）：最高杠杆、能长出可测试动作的那条。
- 其余三格是上下文，不各配一个动作；否则又变成多线程。
- 输出 `root_causes_json`：quadrant / cause / evidence / actionable。
- 如果四格都指向「无解 / 只能忍」→ 标 `escalated` 或 `dropped`，不硬编方案。

### 4.4 方案池（jy-8）

- 简单 issue（`is_stuck=0`）：1–3 条方案即可开试。
- 卡住（`is_stuck=1`，如已 ruled_out ≥2 条）：**≥5 条**方案才许开试。
- 复杂但未卡住（`is_complex=1`、`is_stuck=0`）：仍可 1–3 条，但必须先跑 AQAL。
- 每条方案必须有：
  - 具体动作（「更主动」不算；「每天给 1 位在职 1–3 年的学长发一条内推消息」算）；
  - 第一步；
  - 预期效果；
  - 成本；
  - 成功信号；
  - **如果失败，它排除了什么**（`ruled_out_if_fail`）。
- 方案可以来自 METHODS / 卡片 / 书；v1 不接内容站，只引用已有方法。
- 方案池不是许愿池：每条都要能在一周内试一次；试不了的拆小或删。

### 4.5 实验

- 只选一个方案，不并行；`success_condition` 在开试前定死，之后不许改。
- 默认剂量：7 天 + 至少 3 次尝试（**假设，待验证**）；一次性问题可缩短。
- `follow_up_at` 必填；`dose` 必填；`ruled_out_if_fail` 必填。
- 经 `coach-dispatch` 生成动作：`dispatch_items.issue_id` 指向本 issue；占用当天 ≤3 的一个名额，不绕过上限。
- 每天最多 1 条 issue 动作；不要把 7 天的量一次性塞进今天（由 dispatch 计划生成按 `issue_id` 去重落地；池子可保留多条候选）。
- 实验期间只记录，不中途改判（jy-18）；除非出现安全问题 / 明显不可行。

### 4.6 跟进与判决

到 `follow_up_at` 检查：剂量够了吗？成功条件满足了吗？证据是什么？

| 结果 | 含义 | 下一步 |
|---|---|---|
| `resolved` | 成功条件满足 | 关闭；有效动作进 procedure 候选 / 错题本消灭动作 |
| `continue` | 剂量没够或部分改善 | 只允许续 1 次，设新跟进日 |
| `next_solution` | 方案 ruled_out | 旧方案写「排除了什么」，从池子选下一条 |
| `escalate` | 需要改 goal / strategy / 更深诊断 | 转 `coach-goals` / `coach-review` / 专业帮助 |
| `drop` | 不值得 / 无法复现 / 超范围 | 写原因，关闭 |

- `continue` 只一次；第二次还在拖 → 换方案或 escalate/drop，不无限续。
- `ruled_out` 必须写 `result_note`：实际发生了什么、排除了什么；这是下一条方案的输入。
- `resolved` 必须有证据（dispatch 记录 / mastery 证据 / 外部反馈 / 你的确认）；不接受「我感觉好了」。
- 解决后：有效动作 → `procedure` 记忆候选；如果是重复错误 → 错题本消灭动作；如果改了策略 → coach-goals。diagnose 不直接写这些实体。

## 5. 诊断方法

| 方法 | 什么时候用 | 产出 |
|---|---|---|
| jy-10 三查 | 所有归因 | 具体 / 短暂 / 可改；trait 归因作废 |
| jy-15 五因 | 拖延 / 回避 | 五因之一 + 对应药 |
| AQAL 四象限 | 复杂 / 重复 | 四格原因 + 一个主矛盾 |
| jy-8 穷尽方案 | 卡住 | ≥5 条方案 + 每条排除什么 |
| jy-9 恐惧四格 | 不敢开口 / 怕失败 | 物质 / 精神 / 人际 / 机会四格账 |
| jy-12 杠杆 | 重复手工劳动 | 脚本 / 模板 / 委托 / 谁替我搞定 |
| jy-11 错题本 | 重复错误 | 原因 + 消灭动作；归 review |
| jy-18 阈值 | 实验判效 | 7 天 + 最小剂量；换方法不换目标 |
| 矛盾论 | 多因 | 只选一个主矛盾 |
| 实践论 | 全过程 | 试 → 看 → 改，不空想 |

纪律：方法是为问题服务的，不为了用方法而用；一个方法答不上，就承认「待验证」，不硬套。

## 6. 与派单的集成

- `dispatch_items` 增加 nullable `issue_id`。
- 计划条目的链接规则：`goal_id` / `strategy_id` / `breakpoint_id` / `issue_id` 至少一个；`work` / `life` 维护条目例外（仍需具体动作 + 预写障碍）。
- issue 实验动作可以当「要事」，尤其是它服务主障碍或已卡住很久时；不强制 `most_important_reason`。
- issue 动作仍受每日 ≤3、估时、预写障碍、容量上限约束；不能因为「在诊断」就多塞。
- dispatch 只记录完成 / 实际分钟 / 障碍；issue 的跟进读这些字段，不反向写 dispatch。
- 一个 issue 的实验可以跨多天；每天最多 1 条，`carryover_count` 照常生效。

## 7. 数据模型（schema v11，2 张表）

```sql
issues (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  title_key TEXT NOT NULL CHECK (length(title_key) BETWEEN 1 AND 300),
  source_type TEXT NOT NULL CHECK (source_type IN ('review','dispatch','user','mastery')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','diagnosing','experimenting','resolved','escalated','dropped')),
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  is_complex INTEGER NOT NULL DEFAULT 0 CHECK (is_complex IN (0,1)),
  is_stuck INTEGER NOT NULL DEFAULT 0 CHECK (is_stuck IN (0,1)),
  diagnosis_json TEXT,
  root_causes_json TEXT,
  success_condition TEXT
    CHECK (success_condition IS NULL OR length(success_condition) BETWEEN 1 AND 500),
  current_solution_id TEXT,
  follow_ups_json TEXT NOT NULL DEFAULT '[]',
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  follow_up_at TEXT CHECK (follow_up_at IS NULL OR length(follow_up_at) = 10),
  resolved_at TEXT,
  resolution_note TEXT
    CHECK (resolution_note IS NULL OR length(resolution_note) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'experimenting'
    OR (success_condition IS NOT NULL AND current_solution_id IS NOT NULL AND follow_up_at IS NOT NULL)),
  CHECK (status <> 'resolved' OR (resolved_at IS NOT NULL AND resolution_note IS NOT NULL)),
  CHECK (status NOT IN ('escalated','dropped') OR resolution_note IS NOT NULL)
)

issue_solutions (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 500),
  first_step TEXT NOT NULL CHECK (length(first_step) BETWEEN 1 AND 500),
  expected_effect TEXT NOT NULL CHECK (length(expected_effect) BETWEEN 1 AND 500),
  cost TEXT NOT NULL CHECK (length(cost) BETWEEN 1 AND 500),
  success_signal TEXT NOT NULL CHECK (length(success_signal) BETWEEN 1 AND 500),
  ruled_out_if_fail TEXT NOT NULL CHECK (length(ruled_out_if_fail) BETWEEN 1 AND 500),
  source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) <= 500),
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','trying','worked','ruled_out','abandoned')),
  dose TEXT CHECK (dose IS NULL OR length(dose) <= 200),
  follow_up_at TEXT CHECK (follow_up_at IS NULL OR length(follow_up_at) = 10),
  result_note TEXT CHECK (result_note IS NULL OR length(result_note) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'trying' OR (dose IS NOT NULL AND follow_up_at IS NOT NULL)),
  CHECK (status NOT IN ('worked','ruled_out') OR result_note IS NOT NULL)
)
```

索引：
- `issues_active_title`：`UNIQUE(title_key) WHERE status IN ('open','diagnosing','experimenting')`；
- `issues_status_follow_up (status, follow_up_at)`；`issues_source_created (source_type, created_at DESC)`；
- `issue_solutions_issue_status (issue_id, status)`；`issue_solutions_one_trying`：`UNIQUE(issue_id) WHERE status = 'trying'`。

约束（应用层补 SQL 不表达的）：
- `title_key = trim + collapse whitespace + lowercase`；活动 issue 同 key 命中则 `occurrence_count + 1`、合并 evidence；`occurrence_count >= 2` 置 `is_complex=1` 且不可关闭；终态不参与去重。
- `experimenting` 当前方案必须 `trying`；`resolved` 必须有 `success_condition` + 本次跟进 / 关闭新给的 evidence（创建时的旧 evidence 不算判效）；`escalated` / `dropped` 必须写 note。
- `issue.schedule` 的 `estimated_minutes` 限 1–1440；`issue.schedule` 只在 `experimenting` 且当前方案 `trying` 时可用。
- `is_stuck=1` → 方案池 ≥5 条才允许 `issue_select_solution`；`is_stuck=0`（含复杂未卡住）1–3 条；方案总数 ≤20。
- `continue` 最多 1 次；`next_solution` 把旧方案标 `ruled_out` 并写 `result_note`；累计 `ruled_out >= 2` 自动 `is_stuck=1`。
- `follow_ups_json` append-only；关闭后不静默改历史。
- `survival_days` 查询计算，不存储。

## 8. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `coach-goals` | 目标/障碍/策略问题转过去；diagnose 不建 goal；策略改动归 coach-goals |
| `mastery` | 掌握度缺口转过去；diagnose 不写 evidence；mastery 连续失败可建 issue |
| `coach-dispatch` | issue 实验以 `issue_id` 进派单；diagnose 不写 plan；dispatch stats 供跟进 |
| `coach-review` | review 圈错可建 issue；diagnose 返回 outcome；错题本归 review |
| `memory-store` / `memory-extract` | 有效方案 → procedure 候选；diagnose 不直接写 active 记忆 |
| `proactive-scheduler` | 跟进日提醒；diagnose 不自己定时 |
| `gateway` / `proactive` | 发送/收回答；diagnose 不直接发消息 |
| `eval-harness` | 读 issue 结果 / 存活时间 / 方案数；不写 issue |
| 内容站 | v1 不接；只引用 METHODS / 卡片 |

## 9. v1 范围与延后

**v1 做**：2 张表；四类来源；去重；生命周期；jy-10/15 快速分诊；复杂 issue 跑 AQAL；卡住 issue ≥5 方案；jy-9 / jy-12 按需；实验 + 跟进；`issue_id` 进派单；stats。

**v1.x 延后**：向量去重 / 相似 issue 聚类；内容站推荐方法；issue 模板库；趋势图；自动跟进调度优化；诊断质量评测；多 issue 根因合并。

**待验证（假设）**：
- 7 天 + 3 次尝试是否合适；
- 卡住 ≥5 条方案是否够；
- 只有复杂/重复才跑 AQAL 是否漏诊；
- 用户会主动关 issue；
- `survival_days` 排序是否有用；
- 标题/关键词去重是否够。

## 10. 示例

```
issue：面试被追问「项目里具体负责哪块」时卡壳，30 秒说不清。
source：mastery mock 连续 2 次失败 / review 圈错；occurrence=2 → is_complex=1。
AQAL：
  内心：怕被看出我做得少。
  行为：分工口径没写成一句话；没有 30 秒版本。
  关系：同组人讲得更细，担心对比。
  系统：面试流程偏好追问边界。
主矛盾：行为（没有 30 秒分工稿）+ 内心（怕被看穿）；先修行为，内心用「先讲边界再讲我负责的」降焦虑。
方案池（is_stuck=1，≥5）：
  1. 写 3 条分工 bullet + 30 秒口述稿
  2. 录音回听，改到 30 秒
  3. 找朋友 mock 3 次，追问边界
  4. 看面经同类答法，提炼结构
  5. 面试后要反馈，记录被追问的点
  6. 换叙事：先讲边界，再讲我负责的那块
实验：方案 1+2；7 天；3 次录音；success_condition=3 次 mock 中 2 次 30 秒说清；
  dispatch item：每天 1 次 30 秒口述（issue_id=...）；估时 15min；预写障碍=讲到分工又发散。
跟进：7 天后 2/3 次说清 → resolved；有效动作进 procedure 候选「面试前写 30 秒分工稿」。
```

## 11. 变更记录

- 2026-11-24：coach-diagnose 对齐。决定：四类来源都收；复杂/重复才跑 AQAL；卡住才强制 ≥5 方案；简单 issue 1–3 条；7 天 + 3 次尝试；`continue` 只一次；`issue_id` 进派单；诊断不建 goal、不写 mastery、不做周检。
- 2026-12-08：schema v11 实现确定性核心。新增 `title_key` 规范化去重 + 活动唯一索引；`experimenting` / `resolved` / 终态 CHECK；`issue_solutions` 六字段 NOT NULL、`trying` 剂量 + 跟进 CHECK、单 `trying` 唯一索引；`issue.*` RPC + `marvis issue` CLI；`issue.schedule` 复用 `dispatch.addItem`，不改 dispatch 表。模型叙事 / 自动诊断 / 自动建单留 M3-3b。
- 2026-12-08：独立 review 后修正。`resolved` 必须本次新给 evidence（旧 evidence 不能代替判效）；`issue.schedule` 估时上限 1440；`root_causes` 逐项校验对象与 `actionable` 布尔；stats 按本地日期过滤与计龄；dispatch 计划生成对同一 `issue_id` 每天最多 1 条。
