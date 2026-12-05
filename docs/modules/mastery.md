# mastery（掌握度）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；方法论见 [`../METHODS.md`](../METHODS.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.7（2026-12-05，切片 1–4 已实现 + review 修复：schema v5 / profile / 断点 / 关键点 / 题卷 / 证据 / K 状态机 / RPC / CLI；关键点建议、题卷生成、独立 judge 与 `check()` 已接线；真实 gateway + CLI 链路已用本地 fake provider 打通；真实模型 E2E 受 provider 月度配额阻塞；关键路径待主人过手）。v0.6（2026-12-05，切片 4 review 修复）。v0.5（2026-12-05，切片 4 实现）。v0.4（2026-12-05，切片 1–3 实现）。v0.3（2026-11-23，已对齐）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 断点（breakpoint）：一个可验证的能力点；
- 关键点（key point）：断点内部的可判分单元；
- 证据（evidence）：闭卷检查 / 作品 / 外部验证的记录；
- 掌握状态与复检到期。

**不拥有**：
- 目标 / 障碍 / 断点标题的拆解 → `coach-goals`；
- 通用记忆与原文存储 → `memory-store` / `source_ref`；
- 定时触发 → `proactive-scheduler`；
- 周检叙事 → `coach-review`；
- 对话 → agent core。

**对外接口**（MCP tool / CLI 同名）：
- `profile_list()` / `profile_clone(template_id, new_id)` / `profile_update(id, patch)`
- `create_breakpoint(goal_id, title, profile_id)`
- `propose_key_points(breakpoint_id, source, source_ref)` / `confirm_key_points(breakpoint_id, key_points)`
- `generate_questions(breakpoint_id)` / `save_questions(breakpoint_id, questions)`
- `check(breakpoint_id, answers, closed_book)`：闭卷检查 + 独立 judge + 写 evidence
- `attach_evidence(breakpoint_id, evidence_type, source_ref, note)`：作品 / 外部验证
- `due(within_days)`：给 scheduler / review
- `summary(goal_id)`：给周检
- `contest(evidence_id, reason)`：用户推翻判定

## 2. 状态只有一个维度：能力阶段 K0–K4

| 阶段 | 含义 | 判定问题 | 默认证据类型 |
|---|---|---|---|
| K0 | 不知道是什么 | 「它是什么/为什么需要它」答不出 | 无（K0 诊断） |
| K1 | 知道是什么 | 能定义、识别、解释它是什么、和相近概念的区别 | `closed_book` |
| K2 | 知道怎么做 | 能闭卷讲清步骤、选对方法、预判下一步、指出流程里的错 | `closed_book` |
| K3 | 做出来 | 在受控任务里产出可检查的 artifact（代码过测试/文章/录音/mock） | `artifact` |
| K4 | 真实场景做成 | 在真实场景里用成（真实项目/面试/决策复盘/讲给别人听） | `external` |

**证据类型不是状态，只是证据行的属性**：

| `evidence_type` | 形式 | 能证明的 K |
|---|---|---|
| `closed_book` | agent 出题、闭卷作答、独立 judge 按 rubric 判分 | K1 / K2 |
| `artifact` | 可检查的作品物证（代码/测试/文章/录音/mock 评分） | K3 |
| `external` | 真实场景验证（真实面试/上线项目/听众反馈/决策复盘） | K4 |

- **自报不进 mastery 证据表**：「看过/收藏」只是 `memory-store` 里的记忆，不产生 K。
- **`procedure` 记忆 ≠ K2**：procedure 只存「我怎么做某类事」的 playbook，是 K2 的素材；K2 必须闭卷讲得出来/选得对方法才算。收藏了方法，仍然不算掌握。
- **K4 可选**：不是每个目标都要爬满五级；profile 决定 required 到哪一级。

## 3. 目标域与 required 映射

| 目标域（模板） | required stages | 证据路径 |
|---|---|---|
| technical | `["K2","K3","K4"]` | K2←closed_book, K3←artifact, K4←external |
| reading | `["K2","K3"]` | K2←closed_book, K3←artifact |
| interview | `["K3","K4"]` | K3←artifact（mock）, K4←external（真实面试） |
| generic | `["K2","K3"]` | K2←closed_book, K3←artifact |

> v1 固定「阶段 → 证据类型」映射；`current_stage` 只表示最高已通过阶段，不要求连续。interview 可以从 K0→K3；是否 mastered 只看 required 是否覆盖。

## 4. Profile：模板 + clone

v1 内置 4 个模板；用户 clone 后改 JSON/CLI；agent 可以提议，但写入前必须用户确认（L2，预览 diff）。每次编辑 `version + 1`；evidence 记录 `profile_version` 和 `rubric_version`，旧证据按旧版本解释。

```json
{
  "id": "technical-custom",
  "version": 1,
  "required": ["K2", "K3", "K4"],
  "e1": {
    "question_modes": {
      "K1": ["explain"],
      "K2": ["predict", "find_error", "apply"]
    },
    "coverage": "all_key_points",
    "pass_rule": "core_all_pass && score >= 0.8",
    "rubric": {"准确性": 0.4, "完整性": 0.3, "迁移/应用": 0.3}
  },
  "e2": {
    "artifact_types": ["code", "test_output", "design_doc"],
    "verify": "tests_or_review"
  },
  "e3": {
    "evidence_types": ["interview_feedback", "deployed_link", "teaching_note"],
    "verify": "record_and_reflect"
  },
  "recheck": {
    "intervals_days": [7, 14, 30],
    "on_fail": "drop_one_stage",
    "fail_interval_days": 3
  }
}
```

纪律：
- rubric 维度 v1 固定三维（准确性 / 完整性 / 迁移应用）；权重可按 profile 调整，默认 0.4/0.3/0.3。
- `required` 是 K 阶段的集合；`mastered` 只要求全部覆盖。
- 自定义 profile 不允许把 required 降成空集；空集无法产生任何掌握度。v1 不强制 required 必须含 K1/K2：interview 模板本身就是 `["K3","K4"]`（mock / 真实面试），K3/K4 仍必须由 artifact / external 证据支撑，自报无法通过。
- v1 不做「同一阶段多种证据类型」的 override；真需要时 v1.x 再加 `via` 字段。

## 5. 状态与迁移

```
current_stage = 已通过 evidence 的最高 K 阶段（K0–K4）

status:
  learning   = required 未全部满足
  mastered   = required 全部满足
  regressed  = 最近一次复检失败，current_stage 已降一级
  contested  = 用户推翻某条 evidence，待重检
```

迁移规则：
- 新增 evidence：`current_stage = max(passed stages)`；required 全部覆盖 → `mastered`，否则 `learning`。
- 复检失败：`regressed`；`current_stage` 降到下一级；`next_check_at = now + 3d`；通过后从 7 天重新走。
- 复检通过：`mastered`（如果 required 仍全部满足）；`next_check_at` 按 7 → 14 → 30 → 每 30 天推进。
- 只复检 required 中最高的 stage；失败再往下补检。
- `contested`：该条 evidence 不计入 `current_stage` / required；3 天内用新题卷重检；通过后恢复。
- `mastered` 不是永久状态；到期未复检会出现在 `due()` 里，但不自动降级。

## 6. 闭卷检查协议（K1 / K2）

1. **加载/确认关键点**：3–7 个；每个有 `title`、`expected_points`、`importance`（core/normal）、`target_stage`（K1/K2）、`source_ref`。由 agent 从 source 抽取，用户确认后生效。
2. **题卷覆盖**：每个关键点 ≥1 道题；凡是 `target_stage=K2` 的关键点，必须有 K2 题（怎么做/下一步/选哪个方法/哪里错），不能只问「是什么」；core 关键点 +1 道追问；总题量 5–10。题目的 `target_stage` 不得高于其关键点（store 强制）。超过 7 个关键点或 10 题 → 拒绝，要求 `coach-goals` 拆断点。agent 先 `generate_questions` 出候选，用户确认后 `save_questions` 生效。
3. **K0 诊断**：如果用户连 K1 定义题都答不出，本次记 `current_stage=K0`，不产生掌握度；agent 转去补前置知识，而不是硬推 K2。
4. **闭卷作答**：用户声明「闭卷」；系统记录这个声明，不做屏幕监控——检验的是「无资料条件下能否复述/应用」，不是「你有没有偷看」。
5. **独立 judge**：单独调用（优先不同模型），输入 = 关键点 + expected_points + 题卷 + 答案 + rubric；输出每个关键点的 score/rationale + 三维分数。是否通过由代码按规则重算，不信任模型自报的 `passed` / 总分。
6. **有效性校验**：所有关键点有题 + required 阶段题存在 + core 全过 + 总分 ≥80%；不满足则本次不通过，但 evidence 留痕。
7. **写 evidence**：`evidence_type=closed_book`；`stage` = 本次题卷覆盖的最高 K 阶段（K1 或 K2）；`coverage_json` 记录 key_point → question → stage/score/pass；`judge_model`、`rubric_version`、`profile_version` 必填。
8. **用户可 contest**：争议 evidence 标 `contested`，不计入掌握；重检用新题卷。

## 7. 作品 / 外部验证协议

- **artifact → K3**：用户附 artifact（文件路径、测试输出、文章、录音、mock 评分）。agent 验证存在性；代码类尽量跑测试；写作/表达类按 profile rubric 评审。evidence 记录 artifact 的 `source_ref` 和验证方式。
- **external → K4**：用户附外部证据（面试反馈、上线链接、听众反馈、决策复盘）。agent 只记录 + 追问「这次经历改变了你哪个判断」，不替外部事件打分；evidence 必须有外部 `source_ref` 和一段反思 note。
- 两类都不接受「我说我做到了」；没有 source_ref 的 evidence 不能写入。

## 8. 数据模型

```sql
mastery_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  definition_json TEXT NOT NULL,   -- required / e1 / e2 / e3 / recheck
  version INTEGER NOT NULL,
  is_template INTEGER NOT NULL DEFAULT 0,
  parent_id TEXT,                  -- clone 来源
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

breakpoints (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,           -- 逻辑外键 → coach-goals
  title TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL,
  profile_snapshot_json TEXT NOT NULL,  -- 创建时冻结的 profile 定义；profile 编辑只影响新断点
  current_stage TEXT NOT NULL DEFAULT 'K0',  -- K0–K4
  status TEXT NOT NULL DEFAULT 'learning',   -- learning/mastered/regressed/contested
  next_check_at TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

breakpoint_key_points (
  id TEXT PRIMARY KEY,
  breakpoint_id TEXT NOT NULL,
  title TEXT NOT NULL,
  expected_points TEXT NOT NULL,   -- 答到什么算过；JSON 或自然语言
  importance TEXT NOT NULL,        -- core/normal
  target_stage TEXT NOT NULL,      -- K1/K2
  source_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',  -- active/archived
  created_at TEXT NOT NULL
)

mastery_questions (
  id TEXT PRIMARY KEY,
  breakpoint_id TEXT NOT NULL,
  key_point_id TEXT NOT NULL,
  question TEXT NOT NULL,
  mode TEXT NOT NULL,              -- explain/apply/counterfactual/find_error/predict
  target_stage TEXT NOT NULL,      -- K1/K2
  expected_points TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
)

mastery_evidence (
  id TEXT PRIMARY KEY,
  breakpoint_id TEXT NOT NULL,
  stage TEXT NOT NULL,             -- K1/K2/K3/K4；本次证据证明的最高阶段
  evidence_type TEXT NOT NULL,     -- closed_book/artifact/external
  mode TEXT NOT NULL,              -- explain/apply/counterfactual/find_error/predict/artifact/external/mixed
  source_refs TEXT NOT NULL,       -- JSON array；闭卷指向题卷/答案，作品/外部指向 artifact
  judge_model TEXT,
  rubric_version TEXT,
  profile_version INTEGER NOT NULL,
  coverage_json TEXT,              -- 闭卷: key_point → question → stage/score/pass
  score REAL,
  passed INTEGER NOT NULL,
  contested INTEGER NOT NULL DEFAULT 0,
  contested_at TEXT,               -- contest 发生时间
  contest_reason TEXT,             -- contest 理由；仅随 contested 0→1 写入一次
  note TEXT,
  checked_at TEXT NOT NULL
)
```

约束：
- `mastery_evidence` 只追加；唯一允许的更新是 `contested` 0→1（同时写 `contested_at` / `contest_reason`），纠正通过新 evidence + `contest` 表达。
- 断点创建时把 profile 定义快照到 `profile_snapshot_json`；`profile_update` 只影响之后创建的断点，旧断点继续用快照解释（retarget 延后 v1.x）。
- `current_stage` 是唯一状态；证据类型不是状态。`mastered` = required 的最高阶段 ≤ `current_stage`。
- `source_refs` 用 JSON 数组，因为一次检查有多道题/多个 artifact。
- 存储引擎未定（见 M0 spike）；SQLite/Turso 都用 TEXT 存 JSON，查询先用应用层过滤。

## 9. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `coach-goals` | 创建 goal / obstacle / breakpoint 标题；调用 `create_breakpoint`；不做 evidence |
| `memory-store` | 存通用记忆；mastery 只存 `source_ref`，不复制原文；`procedure` 记忆是 K2 的素材，不是 K2 证据 |
| `proactive-scheduler` | 只调用 `due()`，不写 mastery 状态 |
| `coach-review` | 只读 `summary()` / evidence，生成周检叙事；不写状态 |
| `eval-harness` | 只读 evidence / state，算指标；不写状态 |
| `profile-serve` | v1.x 只读导出 mastery 摘要；不影响写路径 |

## 10. v1 范围与延后

**v1 做**：4 个模板 + clone + JSON/CLI 编辑；K0–K4；闭卷题卷（关键点覆盖、K1/K2 分题、5–10 题、三维 rubric、独立 judge）；作品/外部验证 attach；简单复检（7/14/30/每 30 天，失败降一 stage + 3 天）；5 张表 + 接口。

**v1.x 延后**：GUI profile 编辑器；SM-2 难度因子；PDF/网页自动入库；题卷变体/防背题；自定义 rubric 维度；同一阶段多种证据类型的 override；向量检索；多用户。

**待验证（假设）**：
- 3–7 个关键点、5–10 题足以覆盖技术与阅读类断点；
- 独立 judge 与人工判定的一致性可接受；
- 用户愿意每周做一次 10–15 分钟闭卷检查；
- 自定义 profile 不会被「把 required 降得太低」绕过（v1.x 可加 profile lint）。

## 11. 示例：从目标到 mastered

```
目标：12/31 前能闭卷讲清 RAG，并在项目里用一次。
断点：RAG 三段机制（profile: technical-custom）
关键点：RAG 是什么（K1）/ 召回（K2）/ 重排（K2）/ 生成（K2）；core=召回+生成
闭卷检查：1 道 K1 定义题 + 3 道 K2 核心题 + 2 道 K2 追问；闭卷作答；
    judge：K1 过、K2 核心全过、总分 0.86，覆盖 4/4
    → evidence: stage=K2, evidence_type=closed_book, current_stage=K2
作品：项目里接一个检索 demo，测试通过，附测试输出
    → evidence: stage=K3, evidence_type=artifact, current_stage=K3
外部：面试里讲这个项目，附面试反馈
    → evidence: stage=K4, evidence_type=external, current_stage=K4
结果：mastered（K2/K3/K4 覆盖），next_check = +7d
```

## 12. 实现状态（2026-12-05）

| 切片 | 内容 | 状态 |
|---|---|---|
| 1 | schema v5（5 张表 + 4 个模板）+ profile clone / update + 校验 | 已实现（AI 初稿，待主人过手） |
| 2 | 断点 / 关键点 / 题卷 / 证据 + K 状态机 + 复检 + contest + due / summary | 已实现（AI 初稿，待主人过手） |
| 3 | `mastery.*` RPC + `marvis mastery` CLI | 已实现 |
| 4 | 关键点建议 + 闭卷题卷生成 + 独立 judge + `check()` | 已实现（AI 初稿，待主人过手；真实模型 E2E 未跑） |

实现口径补充：

- `required` 只要求非空；`interview` 模板 required 为 K3/K4。`mastered` 判据 = required 的最高阶段 ≤ `current_stage`。
- 复检按当前可闭卷阶段（≤K2）出题；失败 `regressed` + 降一级 + `fail_interval_days`（默认 3 天），连续失败继续降级并保持 3 天窗口；通过后从 7 天重新走。复检间隔由上一次排期推断，学习期检查不消耗 7→14→30 的节奏；artifact / external 首次达到 `mastered` 时以该时刻写入 `last_checked_at` 作为锚点（覆盖学习期检查时间），保证下一次复检通过后按 14 天推进。通过检查会从全部非 contested 证据重算 `current_stage`，因此未被推翻的 K3/K4 可以恢复。
- 闭卷证据 `stage` 必须等于 coverage 的最高阶段；每个 `target_stage=K2` 的关键点必须有该关键点的 K2 coverage，不能只靠其它关键点的 K2 题凑数。
- `contest` 是唯一允许的 evidence 更新（`contested` 0→1 + 时间 + 理由）；`current_stage` 按剩余非 contested 证据重算。
- artifact / external 证据不要求先确认关键点；闭卷检查必须有 3–7 个 active 关键点和 5–10 道 active 题。
- profile 编辑只影响新断点；旧断点按 `profile_snapshot_json` 解释（retarget 延后 v1.x）。

切片 4 实现口径：

- 模型分两角色：`generator`（关键点 / 题卷）与 `judge`（判卷），独立实例、独立调用；默认复用 extract provider 的 key / base URL / timeout，`MARVIS_MASTERY_MODEL` 覆盖生成模型，`MARVIS_MASTERY_JUDGE_MODEL` 配置不同 judge 模型。未配置 key 时手动 mastery 仍可用，模型方法返回 `4020`。
- `propose_key_points(breakpoint_id, source, source_ref)`：从材料抽 3–7 个关键点，只返回候选、不落库；`source_ref` 由调用方给，模型不能自造。材料超 12k 字符截断。
- `generate_questions(breakpoint_id)`：基于 active 关键点生成 5–10 题，只返回候选；每题 `target_stage` 不得高于其关键点，mode 必须在该 profile 的 `e1.question_modes` 内（未配置时 K1=explain、K2=非 explain）；system prompt 按 profile snapshot 动态生成可用题型，不硬编码 K1/K2 题型。用户确认后用 `save_questions` 落库。
- `check(breakpoint_id, answers, closed_book, source_refs?|session_id?)`：必须显式 `closed_book=true`；答案必须覆盖全部 active 题且不能为空白（RPC 边界与服务层双重校验）；必须给 `source_refs` 或 `session_id` 作为证据来源。judge 逐题给 score / rationale + 三维分数，代码按题面派生 key_point / stage / coverage，并按 rubric 权重重算总分；`passed` 由代码判（全部关键点有覆盖、core 全过、K2 关键点有 K2 coverage、score ≥ 0.8），模型自报的 `passed` / `score` 不采用。单题 `passed = score ≥ 0.8`。
- 首次通过 artifact / external 达到 `mastered` 时，把该时刻写入 `last_checked_at` 作为复检排期锚点（覆盖学习期检查时间）；否则下一次闭卷复检通过后无法推断 7 天档，会退回 7 天而不是推进到 14 天。
- 模型输出非法或请求失败重试 1 次；`unavailable` 不重试。`judge_model` 记录 provider 返回的实际模型名，`rubric_version` 固定 `rubric-v1`（权重变化由 `profile_version` 记录）。
- 题卷生成不自动落库，保持「agent 提议、用户确认」；复检前重新 `generate_questions` + `save_questions` 可换新题卷。
- 切片 4 无 schema 变更。

## 13. 变更记录

- 2026-11-23 v0.1：mastery 节对齐。决定：E0–E3 证据强度；4 模板 + clone；关键点 3–7 / 题卷 5–10 / 全覆盖；rubric 固定三维；简单复检（7/14/30，失败降级 + 3 天）；5 张表 + 接口。
- 2026-11-23 v0.2：掌握度拆成「E 证据强度 × K 能力阶段（K0–K4）」。原因：E0–E3 只描述证据有多硬，没描述能力到哪一级；「知道怎么做」是独立一级（K2），「连是什么都不知道」是 K0。
- 2026-11-23 v0.3：简化为单一状态维度 K0–K4；证据类型（`closed_book`/`artifact`/`external`）降为 evidence 行的属性，不作为第二状态维度；去掉 E0 自报；K4 保留但按 profile 可选。原因：真实使用里证据类型几乎由阶段决定，E×K 矩阵是过度设计。
- 2026-12-05 v0.4：实现对齐。`breakpoints` 增加 `profile_snapshot_json`（profile 编辑只影响新断点，旧断点按快照解释）；`mastery_evidence` 增加 `contested_at` / `contest_reason`，明确 `contest` 是唯一允许的更新；`mode` 增加 `mixed`（闭卷一份证据覆盖多题型）。原因：`profile_version` 若无定义快照无法真正解释旧证据；`contest(reason)` 的理由需要落库。
- 2026-12-05 v0.5：切片 4 实现。新增 `propose_key_points` / `generate_questions` / `check` 三个模型方法；generator 与 judge 分离，judge 输出只提供逐题分数与三维分数，coverage / stage / passed 全部由代码派生并重算；题目的 `target_stage` 不得高于关键点（store 强制）。无 schema 变更。原因：闭卷结论必须可审计，不能把「是否通过」交给模型自报；题卷阶段高于关键点会把证据阶段抬到未覆盖的能力级。真实模型 E2E 未跑。
- 2026-12-05 v0.6：切片 4 review 修复。`check` 拒绝空白答案（服务层与 RPC 边界）；出题 prompt 的可用题型按 profile 动态生成，去掉硬编码 K1/K2 题型；artifact / external 首次达成 `mastered` 时写入 `last_checked_at` 作为复检排期锚点，修复下一次复检后 7→14 推进丢失。无 schema 变更。
- 2026-12-05 v0.7：真实链路验证。真实 gateway + CLI 用本地 fake provider 走通 create → propose → keypoints → gen-questions → questions → check → due → summary，断点 K0 → K2；真实模型 E2E 在 OpenCode Go 端点发现缺少 `x-opencode-session` 会 400，补齐后遇账号月度配额 429，标记 BLOCKED。无 schema 变更。
