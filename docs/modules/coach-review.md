# coach-review（周检与复盘）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；方法论见 [`../METHODS.md`](../METHODS.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.2（2026-12-08，M3-2 确定性核心实现）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 周检六步：对目标 → 回顾 → 圈错 → 析因 → 配解法 → 记录；
- 归因三查（jy-10）与拖延分诊（jy-15）；
- 阈值判效（jy-18）与效果乘法诊断；
- 时间四分类自报（jy-16）；
- 错题本（jy-11）；
- 周检记录、下周主障碍提议、问题转诊。

**不拥有**：
- 目标 / 障碍 / 策略定义（`coach-goals`）；
- 断点证据（`mastery`）；
- 每日派单（`coach-dispatch`）；
- 问题深度诊疗（`coach-diagnose`）；
- 记忆提取（`memory-extract`）；
- 调度与推送（`proactive-scheduler`；v1 投递走 gateway / CLI / Web，IM v1.x）。

**接口**：
- `review_prepare(week_start)`：汇总数据，生成草案；
- `review_send(review_id)`：周六 09:00 发出；
- `review_update(review_id, patch)`：用户回答时更新；
- `review_close(review_id)`：六步收口；
- `review_skip(review_id, reason)`：跳过要留原因；
- `mistake_add` / `mistake_update` / `mistake_list`；
- `stats(range)` / `due()`。

## 2. 周检节奏与窗口

- **窗口**：上周六 00:00 → 本周五 23:59（7 个完整天）；周六 09:00 发出。
- **准备**：09:00 由 `proactive-scheduler` 一次触发 `review_prepare` 并发出（M3-2 实现简化；原设计的 08:30 prepare / 09:00 send 拆分延后）。
- **发送**：09:00 发一条周检草案；不是 20 页报告，六段各 1–3 条。
- **完成**：周六或周日完成均可；用户可改期（如「周日 10 点」）。
- **提醒**：当天 20:00 未开始，提醒一次；再未开始就留在 `due()`，下一条消息提一次，不反复催。
- **跳过**：整周跳过要 `review_skip` 留一行原因；不静默消失。
- **时长**：目标 30 分钟（`AGENTS.md` 学习协议·每周固定动作）；如果超过 45 分钟，砍「圈错」数量，不砍六步。
- 周六 09:00 是 v1 默认，后续可配置；「先定」不写死。

## 3. 六步协议

| 步 | 做什么 | 输入 | 输出 |
|---|---|---|---|
| 1 对目标 | 复述 active goals 的 deadline / 指标 / 可验证动作；确认是否仍有效 | `goal_snapshot_json` | 目标快照；目标本身有问题 → `goal_route`，不在 review 改 |
| 2 回顾 | 系统先给数据，用户只补系统不知道的 | dispatch stats、mastery summary、时间自报、事件 | `stats_json` / `time_report_json` / `wins_json` |
| 3 圈错 | 最多圈 3 个最值得改的错；不是每件 miss 都圈 | missed / partial、失败证据、障碍猜错、策略没执行 | `errors_json`（0–3 条） |
| 4 析因 | 每个错过 jy-10 三查 + jy-15 五因；复杂/重复转诊 | `errors_json` | 每条：具体 / 短暂 / 可改 + 下一动作 |
| 5 配解法 | 每个因配一个动作；行为改动每周只允许 1 条 | 归因、策略剂量、阈值检查 | `solutions_json`；其余进 backlog |
| 6 记录 | 写记录、错题本、转诊、下周主障碍、下周唯一改动 | 前五步 | `reviews` closed；`next_main_obstacle_id` |

规则：
- 六步顺序不能跳；可以某步为空（如这周没有要圈的错），但不能没做。
- 第 2 步系统先给数据，减少「这周干了啥」的回忆成本；用户只纠正和补充。
- 第 3 步最多 3 个错；超过 3 个，先挑「重复出现 / 影响主障碍 / 能改」的，其余进错题本或 backlog。
- 第 5 步「行为改动」只允许 1 条（jy-18：同时只改一件事）；错题记录、转诊、backlog 不算行为改动。
- 第 6 步的下周主障碍是提议；用户确认后由 `coach-goals` 写 `is_main=1`。

### 3.1 方法出处

- 六步：jy-11（「每周真复盘时走完整六步：对目标 → 客观按序回顾 → 圈错 → 析因 → 配解法 → 记录」）。
- 归因三查：jy-10（具体 / 短暂 / 可改）。
- 拖延五因：jy-15。
- 时间四分类：jy-16。
- 阈值效应：jy-18（7 天 + 最小剂量；换方法不换目标）。
- 错题本：jy-11（四类 / 消灭动作 / 同类三次）。
- 效果乘法：`METHODS.md` §1.1「效果 = 时间 × 精力 × 目标 × 策略 × 专注 × 熟练」。
- 持久战：`METHODS.md` §1.2（相持期 ≠ 失败；剂量到了数据说没效 → 换方法不换目标）。
- AQAL 四象限：不归 review；复杂/重复问题转 `coach-diagnose`（`ARCHITECTURE.md` §4.1）。

## 4. 归因与分诊

### 4.1 归因三查（jy-10，硬规则）

每条圈错必须同时过三查，否则不能 `review_close`：

| 查 | 问题 | 不合格例子 | 合格改写 |
|---|---|---|---|
| 具体 | 哪一题 / 哪一句 / 哪个环节？ | 「我表达不行」 | 「项目第 3 问分工口径没背」 |
| 短暂 | 这次 / 这类场景，还是「永远」？ | 「我天生就这样」 | 「这周三、周四的入口选择」 |
| 可改 | 能长出什么下一动作？ | 「下次注意」 | 「每天第一段 90 分钟只做要事」 |

- 主语是「我这个人 / 我的性格 / 我的学校」→ 当场作废，改写成行为句。
- 归因完没有下一动作 → 无效，重归。
- 「题太难 / 运气差」同样过不了三查（不具体、不可改）；该认的错认，认完落到动作。

### 4.2 拖延五因（jy-15）

| 因 | 识别 | 药 |
|---|---|---|
| 路太痛苦 / 看不到结果 | 开始前就烦，拖着不碰 | 拆 3 步，先做最喜欢的一步；不许用别的事替代 |
| 完美主义 | 一直准备，不交 60 分版 | 今天只做 60 分版，做完打勾 |
| 对未来自己过于自信 | 「明天再做也一样」 | 承诺提前到今晚，量减到 10 分钟 |
| 大脑小看未来收益 | 终点模糊，动力低 | 把终点具象化（目标贴出来 / 想「做完就解脱」） |
| 自我欺骗（用简单任务替代困难任务） | 先整理标签、先改排版 | 当场点名「我在用 X 逃避 Y」，回去做 Y 的第一步 |

- 五因都不像 → 标 `other`，转 `coach-diagnose`；不在 review 硬套。
- 第 5 因是用户自述高频（`METHODS.md` §5），review 优先检查。

### 4.3 转诊边界

- review 只做**单因归因 + 分诊**；不做完整根因分析。
- 同一错第三次出现、或原因涉及信念 / 关系 / 环境 / 制度 → 建 `issue` 给 `coach-diagnose`（AQAL 四象限归它）。
- review 不复制 issue 的根因分析；只存一行题面和已排除的归因。

## 5. 判效规则（jy-18）

对每条 active strategy 做阈值检查：

```
days_since_start < 7 或 dose_completed < minimum_dose
  → not_due：只记录，不改判
days_since_start >= 7 且 dose_completed >= minimum_dose
  → 对照目标判 valid / invalid
     invalid → change_method（换方法不换目标）
     valid   → keep / solidify
```

- 周期内只记录不改判；「三天就换方法」= 永远在起跑线换跑鞋。
- 剂量到了、数据说没效 → 换方法；不换目标（持久战：相持期 ≠ 失败）。
- 有效 → 固化，不急着加量；同时只改一件事。
- 整体没效果 → 用乘法公式找接近零的因子（时间 / 精力 / 目标 / 策略 / 专注 / 熟练），先修那个，不加量硬扛。
- 每周问一次「我还在解决那个障碍吗」；答案变了，回到 `coach-goals` 重选主障碍。

## 6. 时间四分类（自报）

- 四格：投资（让未来更值钱）/ 必要消费 / 不必要消费 / 浪费。
- 自报粗估小时数，不要求精确；标 `source="self_report"`。
- 另报一个可选数：`investment_days_90plus`（这周有几天保住 ≥90 分钟投资时间，0–7）。
- 三问：什么可以不做、什么可以交出去、什么可以缩短。
- 投资的定义：可复用、能复利、让未来更值钱；查资料 / 看面经是消费，除非落成卡或动作（jy-16）。
- 自报只用于趋势和「投资时间被谁挤掉」，不当精确考勤；没有数据就标 `unavailable`，不编数字。
- jy-16 原版是日级四格；v1 先做周级自报（4 个数 + 90min 天数），日级四格等更细数据再做。
- v1 不做全量时间追踪；日历集成 v1.x。

## 7. 错题本（jy-11）

四类：

| type | 中文 |
|---|---|
| `careless` | 马虎和习惯出的错 |
| `others_wrong` | 别人说错做错的 |
| `unknown` | 自己不知道而错的 |
| `others_right` | 别人做对而我不知道的 |

- 只收「原因 + 消灭动作」，不收情绪；同一原因不重复记，只补空的消灭动作 / 分类，不覆盖已有值；要改已有字段走 `mistake_update`。
- 原因追到细节再停：「没准备好」不算，「话术第 3 问分工口径没背」才算。
- 每条有类别标签（对象 / 情境 / 目的），出场前翻对应类别。
- `occurrence_count >= 3` → 提示「升级成专项规则」；v1 可由用户手动标 `upgraded` 并填 `upgraded_rule_ref`，自动升级 v1.x。
- 成功经验也记：`wins_json` 记「哪个动作带来的」，不只记错。
- dispatch 晚上「障碍猜错」可以直接 `mistake_add`；周检统一去重、补消灭动作。

## 8. 数据模型（2 张表）

```sql
reviews (
  id TEXT PRIMARY KEY,
  week_start TEXT NOT NULL,                -- 周六
  week_end TEXT NOT NULL,                  -- 周五
  status TEXT NOT NULL DEFAULT 'draft',    -- draft/sent/in_progress/closed/skipped
  goal_snapshot_json TEXT,
  stats_json TEXT,
  time_report_json TEXT,                   -- 四格自报 + 90min 天数
  wins_json TEXT,
  errors_json TEXT,                        -- 0–3 条；含三查与下一动作
  solutions_json TEXT,                     -- 动作 + confirmed/rejected/backlog
  threshold_check_json TEXT,               -- 每条策略 not_due/valid/invalid
  next_main_obstacle_id TEXT,
  source_refs_json TEXT,                   -- dispatch / mastery / event id
  skip_reason TEXT,                        -- 跳过原因（M3-2 补）
  sent_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

mistakes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,                      -- careless/others_wrong/unknown/others_right
  description TEXT NOT NULL,
  cause TEXT NOT NULL,
  cause_key TEXT NOT NULL,                 -- 归一化去重键（M3-2 补）
  elimination_action TEXT,
  category_label TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open',     -- open/eliminated/upgraded
  upgraded_rule_ref TEXT,                  -- 规则/记忆引用；v1 手动，v1.x 自动
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

约束：
- `week_end = week_start + 6 天`；`week_start` 是周六。
- `errors_json` ≤3 条；每条 `attribution.specific/temporary/changeable` 全为 true，且有 `next_action`；否则 `review_close` 拒绝。M3-2 追加：`procrastination_cause` 必填（五因或 `other`）。
- `solutions_json` 里 `status='proposed'` 的动作不能留到 close；行为改动（`strategy_change` / `obstacle_change`）最多 1 条，其余进 `backlog`。
- `threshold_check_json` 覆盖所有 active strategy；未到期的记 `not_due`，不省略。M3-2 中间态：日历门槛已到但尚未判定的记 `due`；判定可为 `valid` / `invalid` / `not_due`（剂量不足，`reason='dose_incomplete'`）。
- `time_report_json.source` 为 `self_report` 或 `unavailable`；小时数 ≥0；`investment_days_90plus` 0–7。
- `next_main_obstacle_id` 必须是已存在的 obstacle；没有 active goal 时可为空。M3-2 只提议，不写 `obstacles.is_main`。
- `mistakes.type` 枚举；同一原因更新 `occurrence_count` 和 `last_seen`，不新增重复行。去重键 `cause_key` = trim + 空白折叠 + lowercase，只在 `status='open'` 内匹配；跨 type 同 cause 也合并，`type` 取首次记录。去重命中只补空的 `elimination_action` / `category_label`，不覆盖已有值。
- `occurrence_count >= 3` 是提示标记，不拒绝写入；`upgraded_rule_ref` 可空。M3-2 标记 `upgraded` 时必填 ref；状态更新按补丁生效后的记录校验（清空 ref / 消灭动作、重开已消灭行都要过同一组约束）。
- `skip_reason` 必填于 `review_skip`；skipped 不写 `closed_at`。
- `closed` 后记录不可改；纠正走下次 review 或一条 amendment 记录，不静默改历史。
- `stats_json` / `goal_snapshot_json` 是当时快照，不随后续数据重算。

## 9. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `coach-goals` | 读 goals / obstacles / strategies；可改 obstacle 状态 / 主障碍；策略改动提议后由 coach-goals 写；不改 goal 定义 |
| `mastery` | 只读 `summary()` / evidence；不写掌握度状态 |
| `coach-dispatch` | 读 plan stats / missed / obstacle_hit；不写派单 |
| `coach-diagnose` | review 建 issue；深度根因 / AQAL 归 diagnose；review 不复制 |
| `memory-store` / `memory-extract` | review 可产生 event/procedure 候选；写入归 extract；不直接写 active 记忆 |
| `proactive-scheduler` | 周六 09:00 一次 prepare + send（08:30 / 09:00 拆分延后）；review 不自己定时 |
| `gateway` | 发送周检、收回答；review 不直接发消息 |
| `eval-harness` | 读 review / mistakes / stats；算周检完成率、错题复发率；不写 review |

## 10. v1 范围与延后

**v1 做**：2 张表；周六 09:00；六步；jy-10 三查；jy-15 五因；jy-16 自报；jy-18 阈值判效；错题本记录 + 次数 + 消灭动作；issue 转诊；下周主障碍 + 每周唯一行为改动；`stats`。

**v1.x 延后**：错题规则自动升级；日历/时间追踪；完整 AQAL 诊疗（归 diagnose）；趋势图 / 多周对比；月检 / 季检；自动生成长篇周报；推送时机优化。

**待验证（假设）**：
- 周六 09:00、30 分钟是否合适；
- 自报四格是否足够支持趋势判断；
- 最多 3 个错是否够；
- 用户会维护错题本；
- 每周只改一件事是否可持续；
- 六步会不会变成 60 分钟审计。

## 11. 示例

```
窗口：上周六 → 本周五；周六 09:00 发出。
目标：PA 15 周，deadline 2027-03-01；指标：3 个模块可演示 + 1 次真实使用。
回顾：派单 12 件，done 7 / partial 3 / missed 2；估时误差 +18%；障碍命中 5/8；
  掌握度：2 个断点 mastered，1 个 due；
  时间自报：投资 8h / 必要 12h / 不必要 4h / 浪费 3h；90min 投资日 3/7。
wins：周四把 PA 模块边界讲给同事听，发现 2 个漏洞（讲给别人听能暴露边界）。
圈错（1 条）：周三、周四先做 langfuse 字段整理（简单），PA 模块边界推到晚上没做。
析因：jy-15 第 5 因（用简单任务替代困难任务）；
  具体：周三/周四 20:00–22:00，选了字段整理而不是模块边界；
  短暂：这两天的入口选择，不是「我懒」；
  可改：把要事放进每天第一段 90 分钟，字段整理放下午。
判效：PA 边界策略已跑 10 天、剂量够，数据说边界仍模糊 → 换方法不换目标：
  从「自己想」改成「每天第一段 90 分钟，列 3 个方案 + 周三找 1 个同行评审」。
配解法（下周唯一行为改动）：PA 模块边界的第一段 90 分钟 + 列 3 方案 + 同行评审。
  错题本：type=careless，cause=入口选简单任务，elimination_action=第一段 90 分钟只做要事；count=1。
记录：下周主障碍保持「PA 模块边界」；其余策略不动；「权限问题」转 coach-diagnose。
```

## 12. 实现映射（M3-2）

| 设计点 | 落点 | 说明 |
|---|---|---|
| 表 | `db.ts` v10 `reviews` / `mistakes` | `week_start` 唯一；status / type / count / 长度 CHECK；`skip_reason`、`cause_key` 为实现补列 |
| 周窗口 | `review-store.ts` `defaultReviewWeekStart` / `reviewWeekEnd` | 默认 = `mostRecentSaturday(today - 7d)`，即最近一个完整周六→周五；显式 `week_start` 必须是周六 |
| prepare | `SqliteReviewRepository.prepare` | 显式 `week_start` 必须是已完整结束的周六窗口；同一 week_start 幂等；快照：active goals + 主障碍 + active strategies、dispatch 周 stats、mastery 摘要、错题统计、阈值检查、plan / breakpoint source refs |
| 状态机 | `prepare` / `send` / `update` / `close` / `skip` | draft → sent → in_progress → closed；skip 任意未收口状态；closed / skipped 不可再改；用户提前回答时保持 in_progress，首次推送补记 `sent_at` |
| 阈值判效 | `buildThresholdCheck` / `applyThresholdJudgements` | <7 天或 start_date 缺失 → not_due；≥7 天 → due；用户判定 valid / invalid / not_due(dose_incomplete)；close 不允许残留 due |
| 六步校验 | `assertCloseable` | 三查全 true、拖延原因与 next_action 必填、无 proposed、confirmed 行为改动 ≤1 |
| 时间四格 | `normalizeTimeReport` | 默认 `unavailable`；自报四格必填、0–168h，90min 天数 0–7 |
| 错题本 | `addMistake` / `updateMistake` / `listMistakes` | 规范化 cause 去重（仅 open；跨 type 合并，type 取首次记录）；count / last_seen 更新，空字段才补；≥3 返回 upgrade hint；按补丁生效后的状态校验 upgraded ref / eliminated 动作 / open cause 唯一 |
| RPC | `review-rpc.ts` | `review.prepare/get/send/update/close/skip/due/stats` + `review.mistake_add/list/update`；4070 / 4074 / 4078；`review.get` 按 id 未命中返回 4074，按 week 未命中返回 `null` |
| CLI | `apps/cli/src/review.ts` | `marvis review ...`；复杂 patch 用 `--file` / `--patch` JSON；week 必须是周六，usage 错误退出 2 |
| 内容方 | `review-providers.ts` `WeeklyReviewProvider` | 周六 09:00 一次 prepare + send；摘要只含窗口 / 目标数 / 未消灭错题数 / 待判定策略数；closed / skipped 不推 |
| stats / due | `SqliteReviewRepository.stats` / `due` | stats 按 week_start 过滤 review，错题为全局错题本口径；closed_rate 分母含 skipped / open；due 返回未收口 review 与 overdue 标记（周六 / 周日为按时，周一才 overdue） |

实现边界：
- v1 不自动写 `coach-goals`；`next_main_obstacle_id` 只是提议。步骤 1 的 `goal_route` 未落 DDL，目标本身有问题时走 `coach-goals`，review 只保留快照。
- `route_to_diagnose` 只记录标记，issue 建单归 M3-3 `coach-diagnose`。
- 模型叙事 / 自动归因改写 / 自动错题升级留 M3-2b。

## 13. 变更记录

- 2026-11-24：coach-review 对齐。决定：周六 09:00 发出（窗口上周六→本周五）；六步；jy-10/15/16/18；时间四格自报；review 可改 obstacle 状态/主障碍、提议策略改动，不改 goal 定义；错题本 v1 记录+次数+消灭动作，自动升级 v1.x；最多 3 个错；每周只允许 1 条行为改动。
- 2026-12-08：M3-2 确定性核心实现（schema v10 + store + RPC + CLI + `weekly_review` 内容方）。补列 `reviews.skip_reason`、`mistakes.cause_key`；阈值检查增加中间态 `due`；close 追加拖延原因必填、skipped 不写 closed_at；内容方摘要只给计数。实现映射见 §12；模型叙事与自动归因留 M3-2b。
- 2026-12-08：M3-2 独立 review 修复。错题去重明确为 cause 身份（跨 type 合并，type 取首次记录），去重命中只补空字段不覆盖；`mistake_update` 按生效状态校验（不可清空 eliminated 动作 / upgraded ref，重开时检查 open cause 唯一）；`next_main_obstacle_id` 非字符串 → -32602；`review.get` 按 id 未命中 → 4074、按 week 未命中仍返回 null；overdue 改为周一才开始；§2 prepare 时间改为实现口径 09:00 一次 prepare+send。
