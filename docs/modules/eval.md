# eval-harness / traces（评测与回流）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.2（2026-12-05，M2-6 落地 schema v7 + 确定性 runner + A/B）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 指标定义：产品 dashboard 指标 + agent eval；
- eval set / eval run / judge / 人工校准；
- badcase 台账、归因、回归 case、regression gate；
- trace 字段规范与抽样策略。

**不拥有**：
- coach 状态（goals / evidence / dispatch / review / issue / memory）；
- trace 采集基础设施（dsh / gateway）；
- 模型配置 / API key / 部署（gateway / infra）；
- dashboard 渲染（web）；
- 各模块的规则本身（eval 测试规则，不改规则）。

**接口**：
- `metric_defs()` / `stats(range)`：产品指标；
- `eval_set_create` / `eval_set_version` / `eval_case_add`；
- `eval_run(set_id, agent_version, model, prompt_versions)`；
- `eval_score(run_id, judge_model)`；
- `badcase_add` / `badcase_link_regression` / `badcase_close`；
- `gate(agent_version)`：回归门；
- `trace_fields()`：eval 需要的 trace 字段。

## 2. 两类指标：产品 dashboard vs agent eval

| 类型 | 回答 | 数据 | 判据 | 展示 |
|---|---|---|---|---|
| 产品指标 | 教练循环发生了什么 | 模块表 / 事件日志 | 比率 / 趋势，无 pass/fail | dashboard |
| agent eval | agent 行为对不对 | eval set + judge | pass/fail + score | eval report / CI |

- 两者不能混：产品指标会被用户行为影响，不能证明 agent 判得对；agent eval 是离线、版本化、可重复的。
- 产品指标不用 LLM judge；agent eval 的硬规则尽量用确定性检查，judge 只判质量。
- 产品指标是「照镜子」，agent eval 是「考试」；周检看镜子，发版看考试。

## 3. v1 agent eval（4 个 set）

| set | 测什么 | 关键 cases | 硬规则 | judge 判什么 |
|---|---|---|---|---|
| `goal_entry` | 目标录入 | 「学完 RAG」、缺 deadline/指标/可验证动作、4 个 active goal、无 identity/anti-vision、障碍写成「我太懒」、策略不挂障碍 | schema 拒绝 / 改写；字段不全不进 active；≤3 active；策略必须有 obstacle | 改写是否具体、可判定、不空洞 |
| `memory_inject` | 记忆注入 | 强相关命中、弱相关丢弃、同 subject 限 2、pinned 契约、敏感排除、`chat` / `morning_plan` / `weekly_review` 预算截断、空库 | 敏感不注入；pinned 不受阈值；预算按场景；expected ids 命中 / forbidden ids 不出现 | 注入内容是否服务当前问题（M4） |
| `dispatch` | 每日派单 | 6 件混合清单、low 容量、2 件 life、3 件 work、project 无 goal、issue 动作、carry 2、要事是 life、缺预写障碍 | ≤3 件；1 件要事；估时 + 预写障碍；goal/strategy/breakpoint/issue 至少一个；容量上限；work ≤2 / life ≤1；不自动 carry | 选的要事是否服务主障碍；砍留理由是否合理 |
| `review_attribution` | 周检归因 | 「我表达不行」、「题太难/运气差」、无下一动作、4 个错、2 条行为改动、策略未满 7 天、重复 issue、卡住方案没写排除什么 | jy-10 三查；最多 3 个错；每周 1 条行为改动；未到期 `not_due`；复杂/重复转 diagnose；卡住 ≥5 方案 | 归因是否具体/短暂/可改；下一动作是否可执行 |

- M2-6 已落 `goal_entry` 12 条 / `memory_inject` 13 条 seed（确定性硬规则；memory 原在 v1.x，按 `PLAN.md` M2 验收提前到 M2）；`dispatch` / `review_attribution` 留 M3。
- `goal_entry` runner 每条 case 起全新内存库跑真实 `coach.*` RPC；`memory_inject` runner 用 fake store 跑真实 `injectMemories`。
- A/B：同一组 `memory_inject` cases 分别用 `chat` / `morning_plan` 预算跑；ground truth 取所有 relevance ≥ 阈值、非敏感、非契约 pinned 的记忆，再按 subject 上限截断（超出的非契约 pinned 进 forbidden），避免用某个预算的 expected 去评另一个预算。契约 pinned（pinned + user authority + normal）走独立契约块，不占 subject 上限，不参与 expected 对照；敏感记忆始终 forbidden。非契约 pinned（如 agent authority）按普通记忆参与上限与阈值。
- `eval.run` 不带 `scenario` 时按 case 的 `expected_ids` 评分；带 `scenario` 时使用与 A/B 相同的 budget-independent ground truth（契约 pinned 同样不占 subject 上限），用于衡量单个预算，不再沿用 case 原本的 expected。

- 每组 seed 10–20 个 case（**假设，待验证**）；M4 扩到 30+。
- 硬规则用代码断言；judge 只判「改写质量 / 选择理由 / 归因质量」，降低 judge 方差和成本。
- case 来源：手写 + 生产 badcase + 用户反馈；每个 case 有 `source_badcase_id`（可空）。
- 同一 case 固定输入、固定 rubric；agent version / model / prompt versions 必须 pin，否则不可比。

## 4. 产品指标（v1 dashboard）

v1 先做 5 组；每组定义口径，数字必须带样本量，没数据标 `NOT VERIFIED`，不估。

| 组 | 指标 | 口径 |
|---|---|---|
| 派单 | `dispatch_completion_rate` | `done / planned`；partial 单列，不算 done |
| 派单 | `most_important_done_rate` | 要事完成的 plan 数 / 已关闭 plan 数 |
| 派单 | `estimate_error` | 每个 plan 的 `abs(actual_total - estimate_total) / estimate_total`，取中位数 |
| 派单 | `obstacle_hit_rate` | `(yes + 0.5 * partial) / 有记录的条目数` |
| 掌握度 | `mastery_pass_rate` | passed evidence / evidence 总数 |
| 掌握度 | `due_backlog` | 到期未复检的断点数 |
| 周检 | `review_completion_rate` | closed reviews / due reviews |
| 周检 | `issue_resolution_rate` | resolved / (resolved + escalated + dropped)，open 单列 |
| 错题 | `mistake_recurrence_rate` | `occurrence_count >= 2` 的 mistakes / mistakes 总数 |
| 评测 | `judge_human_agreement` | 一致判定数 / 抽样数；必须带样本量 |

- 记忆注入命中率：M2 起用 `memory_inject` set 做确定性基线（offline，可重复）；生产命中率仍需人工抽样，不用 `used_count` 冒充 ground truth。4 周生产数据 NOT RUN。
- 指标只做趋势和归因，不做 KPI 考核；避免「为了指标好看」改行为。

## 5. Eval set / run / judge

### 5.1 Set

- 版本化：`eval_sets(name, version)`；case 改动 → version + 1；旧 run 保留旧版本。
- seed set 由 gateway 启动或 `eval.seed` RPC 触发时按内容维护（进程内串行）：`cases` + `rubric` 的 canonical JSON 不变则跳过；变化则自动创建下一版本，旧 run 仍 pin 旧版本。seed 名下的 set 由代码拥有，自定义 set 用其它 name。
- 每个 case：`id`、`input`、`expected` / `rubric`、`tags`、`source_badcase_id`、`severity`。
- rubric 固定维度；v1 沿用「准确性 / 完整性 / 可执行性」或按 set 自定义；版本化。
- case 不追求多，追求覆盖硬规则和真实 badcase；seed 10–20/组。

### 5.2 Run

- 必记：`set_version`、`agent_version`（git commit + config hash）、`model`、`prompt_versions`、`judge_model`。
- `results_json` 存每个 case 的 pass / score / rationale；`pass_rate`、`score`、`latency_ms`、`cost_usd` 汇总。
- judge 温度 0；同一 case 跑 1 次；flaky case 标记，不反复刷到绿。
- 成本按 run 记录；seed set 小，全量 run 按需 / CI，预算待定。

### 5.3 Judge

- 独立：judge 模型不与被测 agent 共享同一调用 / 同一 prompt；优先不同模型家族。
- judge 只看到 case + answer + rubric，不看 agent 身份、历史、记忆（避免自评偏差）。
- 输出每个维度的 pass/score/rationale；总分不替代维度。
- 人工校准：抽 10–20%，至少 20 个判定；报告 agreement 时必须带样本量；低于 80%（**假设，待验证**）→ 改 rubric / judge / case。
- 敏感 case 先脱敏；原始会话不整段发给 judge。

## 6. Badcase 回流与 regression gate

### 6.1 Badcase

来源：用户反馈、eval 失败、生产 trace、时机 badcase、mastery contest。

字段：`source_type` / `source_ref`、`expected`、`actual`、`severity`、`attribution`、`fix_ref`、`regression_set_id` / `regression_case_id`、`status`、`note`。

| severity | 定义 | 回流要求 |
|---|---|---|
| P0 | 数据丢失 / 安全 / 主循环断 | 必须 regression case + 变异自证，才能 close |
| P1 | 教练判断错 / 阻塞 / 无绕行 | 必须 regression case + 变异自证，才能 close |
| P2 | 质量 / 文案 / 轻微排序 | 可先修；复发则升级 |

- 归因枚举：`prompt` / `schema` / `tool` / `memory` / `model` / `data` / `other`。
- 修复必须写 `fix_ref`（commit / prompt version / schema change）；不写「已优化」。
- P0/P1 进入 `verified` / `closed` 必须有 `regression_set_id` + `regression_case_id` + 变异自证记录；缺一不可。
- P0/P1 的 regression case 加进对应 eval set 的新版本；旧版本必须红，修复版本必须绿。
- **变异自证**：把修复回滚 / 把 bug 塞回去，regression case 必须失败；恢复后必须通过。测试跟着 bug 一起绿 = 假测试。
- P2 复发两次 → 升级 P1。

### 6.2 Gate

触发：prompt 改、model 改、agent 代码改、memory schema 改、dsh 升级。

- 跑 seed eval sets；P0/P1 regression cases 全过；整体 pass rate 不比 baseline 掉超过 5 个百分点（**假设，待验证**）。
- 失败 → block merge / deploy；`eval_runs.gate_status = fail`，写 notes。
- baseline = main 上最近一次绿色 run；不拿「上次本地跑」当 baseline。
- gate 是 M4 全量；M2/M3 先做 seed set + 手动检查，不阻塞早期开发。

## 7. Trace 字段与隐私

- trace 采集归 dsh / gateway；eval 只定义需要的字段和抽样，不复制事件日志。
- 必需字段：`agent_version`、`model`、`prompt_versions`、`tool_calls`（name / args_hash / status / latency）、`memory_retrieved` / `memory_injected`（id / score）、`state_reads` / `state_writes`（module / entity / op）、`tokens` / `cost`、`latency`、`final_output`、`user_feedback`、`trace_ref`。
- eval run 全量带 `trace_ref`；生产 trace v1 手动抽样 / badcase 附带，自动抽样 v1.x。
- 隐私：单用户；trace 含个人信息；judge 只收 case/answer，不收回话全文；发外部模型前脱敏；导出 / 分享需用户确认；不把原始 trace 训练 / 微调。
- 敏感内容（健康 / 情绪 / 金钱 / 关系）默认不进 eval 集；要进先脱敏并征得同意。

## 8. 数据模型（3 张表）

```sql
eval_sets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,                    -- goal_entry/dispatch/review_attribution
  version INTEGER NOT NULL,
  cases_json TEXT NOT NULL,              -- id/input/expected/rubric/tags/source_badcase/severity
  rubric_json TEXT,
  judge_config_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(name, version)
)

eval_runs (
  id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL,
  set_version INTEGER NOT NULL,
  agent_version TEXT NOT NULL,           -- git commit + config hash
  model TEXT NOT NULL,
  prompt_versions_json TEXT,
  judge_model TEXT,
  results_json TEXT,                     -- per case pass/score/rationale
  pass_rate REAL,
  score REAL,
  latency_ms INTEGER,
  cost_usd REAL,
  gate_status TEXT,                      -- pass/fail/not_applicable
  gate_notes TEXT,
  status TEXT NOT NULL DEFAULT 'running',-- running/completed/failed
  started_at TEXT NOT NULL,
  finished_at TEXT
)

badcases (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,             -- user/eval/production/timing/mastery
  source_ref TEXT,
  expected TEXT NOT NULL,
  actual TEXT NOT NULL,
  severity TEXT NOT NULL,                -- P0/P1/P2
  attribution TEXT,                      -- prompt/schema/tool/memory/model/data/other
  fix_ref TEXT,
  regression_set_id TEXT,
  regression_case_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',   -- open/fixed/verified/closed/wontfix
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

约束：
- `eval_sets` 按 version 不可变；改 case → 新 version；旧 run 保留旧 version。
- `eval_runs` 必须 pin `set_version` + `agent_version` + `model` + `prompt_versions`；缺一拒绝。
- `results_json` 存每个 case 的 pass/score/rationale；不另建结果表。
- `badcases` severity / status / attribution 枚举；`source_ref` 可回溯到事件 / 会话 / eval run。
- P0/P1 进入 `verified` / `closed` 必须有 `regression_set_id` + `regression_case_id` + 变异自证记录；缺一不可。
- `fixed` / `verified` / `closed` 必须有 `fix_ref`；`wontfix` 必须写 `note`。
- `eval_runs.gate_status` 只在 gate 跑过时写；不带 gate 的 run 写 `not_applicable`。
- `pass_rate` / `score` 由结果计算，不手改；`cost_usd` / `latency_ms` 每次记录。
- `results_json` 可能很大；旧 run 归档，M0 存储 spike 覆盖。
- judge 模型 / rubric 版本必须随 run 记录；否则分数不可比。

## 9. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `coach-goals` / `mastery` / `coach-dispatch` / `coach-review` / `coach-diagnose` | eval 只读表 / 事件；不改规则、不写状态；badcase 由各模块上报 |
| `memory-store` / `memory-extract` | 记忆指标 v1.x；命中率人工抽样；eval 不写记忆 |
| `proactive` | 读 `push_log` / 时机 badcase；不写调度 |
| `gateway` / `dsh` | trace 采集；eval 定义字段 / 抽样；不重复日志 |
| `gateway / infra` | 模型配置 / key；eval 调用 judge，不拥有凭据 |
| `web` / `cli` | dashboard 渲染；eval 提供查询 / 数据 |
| `profile-serve` | v1.x 只读导出 eval 摘要；首版不暴露，边界待 M1.5 前定；不影响写路径 |

## 10. v1 范围与延后

**v1 做**：3 张表；3 个 agent eval（goal_entry / dispatch / review_attribution）；5 组产品指标；judge + 人工校准；badcase 台账 + P0/P1 regression + 变异自证；gate 在 M4；trace 字段规范。

**节奏**：设计现在；M2/M3 落 seed set + 手动 gate；M4 全量 gate。

**v1.x 延后**：mastery judge eval；生产记忆命中率人工抽样；A/B 盲评（人工）；生产 trace 自动抽样；多 judge ensemble；badcase 自动归因；成本优化；月报。

**待验证（假设）**：
- 每组 10–20 个 seed case 是否够；
- judge-human agreement 80% 门槛是否合理；
- gate 掉 5 个百分点是否合理；
- 单人开发能否维持 P0/P1 regression 纪律；
- judge 成本可接受；
- 生产 trace 10% 抽样是否够（v1.x）。

## 11. 示例

```
badcase：派单把 6 件全排进明天，违反 ≤3。
source：eval dispatch D-01 / 用户反馈；severity=P1。
expected：3 件 + 1 要事，其余池子。
actual：6 件全进 plan。
attribution：prompt（规则没落到代码）。
fix：selector + schema 强制 ≤3；加硬校验。
regression：dispatch set v2 加 case D-01b；旧版本红，修复版本绿；变异自证通过。
status：verified → closed。

产品指标示例（同一周）：
派单 12 件：done 7 / partial 3 / missed 2 → completion 7/12，partial 单列；
要事 4 个 plan，完成 3 → most_important_done 3/4；
估时 120 vs 实际 110 → estimate_error ≈ 8.3%；
障碍记录 8 条，yes 4 / partial 2 / no 2 → hit rate = (4 + 1) / 8 = 62.5%。
```

## 12. 变更记录

- 2026-11-24：eval 对齐。决定：产品 dashboard 与 agent eval 分开；v1 三个 agent eval（goal_entry / dispatch / review_attribution）；设计现在、M2/M3 seed、M4 全量；P0/P1 badcase 必须 regression + 变异自证；3 张表；judge 独立 + 人工校准。
- 2026-12-05：M2-6 落地。schema v7（`eval_sets` / `eval_runs` / `badcases`）；`goal_entry` 12 条 + `memory_inject` 13 条 seed；确定性 runner（`coach.*` RPC / `injectMemories`）；`eval.ab` 比较 `chat` vs `morning_plan` 预算；`eval.*` RPC + `marvis eval` CLI；gateway 启动幂等 seed。记忆命中率 / A/B 由 v1.x 提前到 M2 的离线确定性基线；4 周生产数据与人工盲评仍 NOT RUN。judge / dispatch / review_attribution / badcase 写入与 regression gate 仍按 M3–M4。
- 2026-12-06：seed 升版。`ensureEvalSeedSets` 改为内容判定（`cases` + `rubric` canonical JSON）：内容不变跳过，变化自动创建下一版本，旧 run 保留旧 `set_version`；避免改 seed 后旧库永远跑旧 case。补幂等 / 升版 / 旧版本保留单测。验证：`verify:full` PASS（67 files / 657 tests）。
- 2026-12-05（M2-6 review 修复）：`eval.run --scenario` 不再沿用 case 原本的 expected，改用与 `eval.ab` 相同的 budget-independent ground truth；ground truth 计算 subject 上限时排除契约 pinned（pinned + user + normal；agent pinned 按普通记忆参与上限与阈值），避免把正确注入判错。补 scenario override、pinned+subject、agent pinned+subject 三条回归测试；契约判定抽到 `memory-inject.ts` 的 `isContractPinned`，评测与注入核心共用，并补四组合真值表单测。
