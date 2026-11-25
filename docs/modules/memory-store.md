# memory-store（记忆存储）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.2（2026-11-25，加 `sensitivity`）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 四类记忆条目：`preference` / `fact` / `event` / `procedure`；
- 证据（`memory_evidence`）与 `source_ref`；
- 状态生命周期（candidate → active → contested / superseded / archived）；
- CRUD、FTS5 检索、导出。

**不拥有**：
- 提取（`memory-extract`）；
- 注入排序与 token 预算（`memory-inject`）；
- 掌握度证据（`mastery`）；
- 会话日志（dsh）；
- 调度（`proactive-scheduler`）。

**对外接口**：`create` / `update` / `confirm` / `archive` / `get` / `search` / `list` / `add_evidence` / `supersede` / `mark_retrieved` / `feedback` / `export`。

## 2. 四类记忆

| kind | 存什么 | 例子 | 不存什么 |
|---|---|---|---|
| `preference` | 稳定的偏好/厌恶/风格 | 「面试时不喜欢被问八股」 | 一次性情绪 |
| `fact` | 稳定事实/关系/目标 | 「在准备春招，目标岗位是 AI 产品」 | 一次具体发生的事 |
| `event` | 具体发生的事 | 「10/27 乐元素面试，项目题没接住」 | 稳定真理 |
| `procedure` | 「我怎么做某类事」的 playbook | 「面试前先写三个项目故事」 | 掌握度证据；它只是 K2 素材 |

## 3. 状态生命周期

```
candidate ──你确认 / ≥2 次独立会话──→ active
active ──你纠正 / 发现冲突──→ contested
contested ──重验通过──→ active
active ──确认被新记忆取代──→ superseded
任意状态 ──你归档──→ archived
```

- `candidate` 默认不参与正常注入；只在 `memory review` / 会话开始的待确认提示里出现。
- `active` 才参与 `memory-inject`。
- `contested` / `superseded` / `archived` 不作为权威记忆注入。
- 转正：你确认，或同一内容在 ≥2 个不同 `session_ref` 被独立提取（14 天内）。
- `supersedes_id` 只能指向一条旧记忆；旧记忆 `superseded_at` 记录时间。

## 4. origin 与 confidence

| origin | 含义 | confidence |
|---|---|---|
| `user_stated` | 你亲口说的 | 1.0（contested 时降为 0） |
| `inferred` | agent 从行为/对话推断 | `min(0.9, 0.3 × 独立证据日期数)`；3 个日期到 0.9 |
| `imported` | 从旧笔记导入 | 0.5，待你确认或证据补足 |

- `importance` 1–10，提取时打分，你可改；它和 confidence 分开。
- `evidence_count = COUNT(DISTINCT observed_at)`，不单独存。
- `feedback_score` = -1 / 0 / 1（点踩/无/点赞）。
- `retrieved_count` = 被注入次数；`used_count` = agent 显式标记「用了这条」+ 你的反馈。后者是代理指标，不是 ground truth；真正的命中率在 eval 层抽样人工判。

### 4.1 敏感标记

- `sensitivity`：`normal` / `sensitive`；由 `memory-extract` 建议，你可改。
- `sensitive`：只本地；默认不进 eval；导出默认脱敏；不发给第三方；注入只在本地 / 已认证上下文。
- 不确定时标 `sensitive`（安全默认）。

## 5. 冲突与取代（A 方案）

1. 提取器发现新信息与某条 `active` 记忆冲突 → 新记忆先入 `candidate`，带 `supersedes_id` 提议。
2. 你在场 → 问「这条新信息是否取代旧结论？」附 diff；你确认才切换。
3. 你不在场 → 旧记忆保持 `active`；新记忆 `candidate`；下次会话浮出冲突。
4. 确认取代 → 旧 `superseded` + `superseded_at`；新 `active`。
5. 拒绝取代 → 新记忆 `archived`（note 记「rejected」），旧不变。
6. `user_stated` 的旧记忆不能被 `inferred` 的新记忆静默取代；必须你确认。

## 6. 检索边界

- `search(query, filters)` 只返回候选 + 简单分数；不做 LLM 重排。
- `memory-inject` 负责最终排序：importance × recency × usage，加 token 硬上限。
- 注入时排除 `candidate` / `contested` / `superseded` / `archived`。
- FTS5 中文分词方案待 M0 spike（trigram / jieba / Turso 能力）。
- `get` / `list` 供 CLI 翻看、编辑、归档。

## 7. 数据模型

```sql
memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- preference/fact/event/procedure
  content TEXT NOT NULL,
  origin TEXT NOT NULL,            -- user_stated/inferred/imported
  sensitivity TEXT NOT NULL DEFAULT 'normal', -- normal/sensitive
  subject_type TEXT,               -- goal/project/person/topic；可空
  subject_id TEXT,                 -- 逻辑外键
  importance INTEGER NOT NULL,     -- 1–10
  confidence REAL NOT NULL,        -- 派生/缓存，0–1
  status TEXT NOT NULL,            -- candidate/active/contested/superseded/archived
  supersedes_id TEXT UNIQUE,       -- 取代哪条旧记忆；一条旧记忆只能被一条新记忆取代
  superseded_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_retrieved_at TEXT,
  retrieved_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  used_count INTEGER NOT NULL DEFAULT 0,
  feedback_score INTEGER NOT NULL DEFAULT 0  -- -1/0/1
)

memory_evidence (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,        -- event log id / file path / URL
  observed_at TEXT NOT NULL,       -- 事实发生的日期，不是提取时间
  session_ref TEXT,                -- 用于「≥2 次独立会话」判定
  excerpt TEXT,
  created_at TEXT NOT NULL
)
```

约束：
- `kind` / `origin` / `status` / `sensitivity` / `feedback_score` 做 schema 校验。
- `sensitivity='sensitive'` → 只本地；默认不进 eval；导出默认脱敏；不发给第三方。
- `evidence_count` 用查询算；`confidence` 在 evidence 变化时重算。
- `subject_type/subject_id` 可空；为空表示全局记忆。
- 导出格式：JSONL（memories + evidence）+ Markdown（人类可读），带 `schema_version` 和 status。

## 8. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `memory-extract` | 写 `candidate` + `memory_evidence` + `sensitivity` 建议；不直接把候选升 `active` |
| `memory-inject` | 读 `active` 记忆；排序和 token 预算归它；sensitive 只在私有上下文 |
| `mastery` | 读 `source_ref`；`procedure` 记忆是 K2 素材，不是 K2 证据 |
| `coach-goals` | 目标实体在 coach 侧；memory-store 可存「关于目标的事实」，不复制 goal 表 |
| `eval-harness` | 读 counts / feedback / trace；不写记忆；sensitive 不进 eval |
| `profile-serve` | v1.x 只读导出；不写 |

## 9. v1 范围与延后

**v1 做**：四类记忆；`memory_evidence` 多证据；origin/confidence；candidate 审核；A 方案取代；`sensitivity` 标记；FTS5 检索；JSONL/Markdown 导出（敏感默认脱敏）。

**v1.x 延后**：向量检索；自动实体抽取/知识图谱；多源冲突可视化；记忆健康度评分；批量导入旧笔记的实体对齐。

**待验证（假设）**：
- FTS5 中文分词方案在真实语料上够用（M0 spike）；
- 你会每周花 10 分钟翻 candidate / contested；
- `inferred` 的 0.3×日期数 置信度公式符合直觉；
- `used_count` 作为代理指标与人工命中率的相关性可接受。

## 10. 示例

```
候选：你说「面试时不喜欢被问八股」→ kind=preference, origin=user_stated,
      status=active, confidence=1.0, subject=interview
候选：agent 从三次对话推断「你晚上更容易进入深度工作」→ kind=preference,
      origin=inferred, evidence=3 个不同日期, confidence=0.9, status=active
取代：旧「目标岗位是后端」→ 新「目标岗位是 AI 产品」
      新记忆 candidate + supersedes_id=旧；你确认后旧 superseded，新 active
procedure：「面试前先写三个项目故事」→ kind=procedure, status=active
      它只是 K2 素材；要算 K2，仍需闭卷讲清为什么这三个故事、怎么讲
```

## 11. 变更记录

- 2026-11-23：memory-store 节对齐。决定：四类记忆；`memory_evidence` 多证据 + `observed_at`/`session_ref`；`origin` + confidence 规则；candidate 转正（你确认或 ≥2 次独立会话）；A 方案取代（不静默覆盖）；FTS5 检索，排序归 inject；`used_count` 为代理指标；导出 JSONL + Markdown。
- 2026-11-25：加 `sensitivity`（normal/sensitive）。决定：敏感记忆只本地、默认不进 eval、导出默认脱敏；由 `memory-extract` 建议、用户可改；不确定按 sensitive。
