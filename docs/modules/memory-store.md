# memory-store（记忆存储）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.6（2026-12-06，敏感注入表述对齐 `memory-inject` v1 规则 + search 分数归一化口径；无 schema 变更）。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 四类记忆条目：`preference` / `fact` / `event` / `procedure`；
- 证据（`memory_evidence`）与 `source_ref`；
- 状态生命周期（candidate → active → contested / superseded / archived）；
- scope 隔离（user / project / agent）；
- authority（user / agent）与 pinned 用户契约；
- rejected-value tombstone（`memory_rejections`）；
- append-only 变更审计（`memory_audit`）；
- CRUD、FTS5 检索、导出。

**不拥有**：
- 提取（`memory-extract`）；
- 注入排序、阈值与 token 预算（`memory-inject`）；
- 掌握度证据（`mastery`）；
- 会话日志（dsh）；
- 调度（`proactive-scheduler`）；
- 项目共识文档（L1：仓库 `AGENTS.md` / `docs/`，由 git 管理，不进本库）。

**对外接口**：`create` / `update` / `confirm` / `contest` / `archive` / `forget` / `reject` / `pin` / `unpin` / `lift_rejection` / `get` / `search` / `list` / `list_rejections` / `list_audit` / `archiveStaleCandidates` / `add_evidence` / `supersede` / `mark_retrieved` / `feedback` / `export`。

## 2. 四类记忆

| kind | 存什么 | 例子 | 不存什么 |
|---|---|---|---|
| `preference` | 稳定的偏好 / 厌恶 / 风格 / 行为契约 | 「面试时不喜欢被问八股」；「方案先给取舍，不要直接改代码」 | 一次性情绪；未经确认的推断 |
| `fact` | 稳定事实 / 关系 / 目标 | 「在准备春招，目标岗位是 AI 产品」 | 一次具体发生的事 |
| `event` | 具体发生的事 | 「10/27 乐元素面试，项目题没接住」 | 稳定真理 |
| `procedure` | 「我怎么做某类事」的 playbook | 「面试前先写三个项目故事」 | 掌握度证据；它只是 K2 素材 |

- 一条记忆只放一个事实；`content` 1–200 字。
- `preference` 也承载**行为契约**（什么时候只要方案、什么时候直接实施）。行为契约必须 `pinned + authority='user'`，由用户确认后才生效。
- `preference` / `procedure` 塑造行为：`inferred` 只能用户确认；`user_stated` 的直接陈述可直接 active。
- `fact` / `event`：`inferred` 需 ≥2 个独立会话 / 14 天；`user_stated` 直接 active。

## 3. 状态生命周期

```
candidate ──user_stated 直接陈述（normal / 非 supersede）──→ active
candidate ──用户确认 / inferred fact|event ≥2 次独立会话──→ active
candidate ──inferred preference|procedure──────────────────→ 仍 candidate（只能用户确认）
candidate ──sensitive / supersede / imported──────────────→ 仍 candidate（等用户）
candidate ──用户拒绝──────────────────────────────────────→ archived + tombstone
active ──你纠正 / 发现冲突────────────────────────────────→ contested
contested ──用户确认 / 重验通过───────────────────────────→ active
active ──确认被新记忆取代─────────────────────────────────→ superseded + tombstone(旧值)
任意状态 ──归档───────────────────────────────────────────→ archived（不写 tombstone）
任意状态 ──用户遗忘───────────────────────────────────────→ archived + tombstone
pinned：仅 active + authority='user'；归档 / 取代前必须先 unpin
```

- `candidate` 默认不参与正常注入；只在 `memory review` / 会话开始的待确认提示里出现。
- `active` 才参与 `memory-inject`；`contested` / `superseded` / `archived` 不作为权威记忆注入。
- 转正：
  - `user_stated` + `normal` + 无 `supersedes_id` → 直接 `active`，`authority='user'`；`source_ref` 必须指向 user 事件（由 `memory-extract` 校验，store 信任 origin 分类）。
  - `inferred` `fact` / `event` 可在同一内容于 ≥2 个不同 `session_ref` 被独立提取、且存在两条来自不同 `session_ref` 的证据日期相差 ≤14 天时自动转正。
  - `inferred` `preference` / `procedure` 只能用户确认；`imported` / `sensitive` / 带 `supersedes_id` 的候选也等用户。
  - 带 `supersedes_id` 的候选必须走 `supersede`，不自动转正：否则新旧两条会同时 `active`。
- `authority='user'` 的记忆不能被 `authority='agent'` 的写入静默取代或编辑；用户确认后 authority 升为 `user`。
- `pinned` 是用户契约：只能用户 pin；pin 后 authority 升为 `user`；同一时刻最多 20 条 pinned；`memory-inject` 单独注入，不计入普通相关性阈值；pinned 不能被 contest，归档 / 取代前必须先 unpin。
- `reject` 只用于 candidate / contested；active 的否定用 `forget`（归档 + tombstone）。
- `archive` 是清理，不写 tombstone；`forget` 是「别再记这条」，写 tombstone。
- 存在 live 取代候选时不能归档旧记忆：先确认或拒绝候选，否则候选既不能 `confirm`（必须走 `supersede`）也失去取代目标。归档候选本身可以，并会释放取代槽位。

### 3.1 低价值候选自动归档

- `archiveStaleCandidates()`：满足以下全部条件 → `archived`：
  - `status='candidate'`；
  - `authority='agent'`（用户授权候选不动）；
  - `sensitivity='normal'`；
  - `supersedes_id IS NULL`（冲突提议不动）；
  - `importance <= 3`；
  - `created_at` 严格超过 30 天（30 天整不归档）。
- `add_evidence` 不重置计时：按首次 `created_at` 算，避免反复补证据让低价值候选永不过期。
- D 档低价值也归档：`inferred` preference/procedure 只要 normal、无 supersede、importance ≤3，同样在 30 天后归档；sensitive 不归档。
- 归档是清理，不是拒绝：**不写 tombstone**；同值以后可以重新抽取。
- 审计 `action='archive'`、`actor='system'`、`reason='stale_candidate'`。
- 30 天 / importance 3 是初始假设，可配置；定时调用归 gateway / M2-1b，store 只提供方法。

### 3.2 审核分层

| 档 | 条件 | 状态 | 用户负担 |
|---|---|---|---|
| A 直接说 | `user_stated`，normal，非 supersede | active | 无；错了再改 |
| B 证据够 | `inferred` fact/event，≥2 独立会话 / 14 天 | active | 无 |
| C 证据不足 | `inferred` fact/event，<2 会话 | candidate | 周报批量；低价值 30 天自动归档 |
| D 高风险 | `inferred` preference/procedure、sensitive、supersede 用户记忆、imported | candidate | 对话内确认 / 周报异常；低价值（≤3、normal、无 supersede）30 天自动归档 |

- 周报只列异常（高 importance / 冲突 / 敏感 / 反复出现），最多 10 条；支持批量确认 / 忽略。
- D 档在对话中高相关时由 agent 问一句；每会话最多一次，忽略不追问。
- 周报 / 对话内确认的 UI 归 M2-1b / M2-3；本切片只落 store 策略。

## 4. origin、confidence、authority

| origin | 含义 | confidence |
|---|---|---|
| `user_stated` | 你亲口说的 | 1.0（contested 时降为 0） |
| `inferred` | agent 从行为/对话推断 | `min(0.9, 0.3 × 独立证据日期数)`；3 个日期到 0.9 |
| `imported` | 从旧笔记导入 | 0.5，待你确认或证据补足 |

- `importance` 1–10，提取时打分，你可改；它和 confidence 分开。
- `evidence_count = COUNT(DISTINCT observed_at)`，不单独存。
- `feedback_score` = -1 / 0 / 1（点踩/无/点赞）。
- `retrieved_count` = 被注入次数；`used_count` = agent 显式标记「用了这条」（如引用 `[mem:id]`）；`feedback_score` 是你单独的点赞 / 点踩。`used_count` 是代理指标，不是 ground truth；真正的命中率在 eval 层抽样人工判。

### 4.1 authority 的派生与升级

| 事件 | authority |
|---|---|
| create `origin='user_stated'` | `user` |
| create `origin='inferred'` / `'imported'` | `agent` |
| 用户显式覆盖 tombstone 后 create（`overrideRejection=true` + actor=user） | `user` |
| 用户 `confirm` | `user` |
| `supersede` 且 `confirmedByUser=true` | 新记忆升 `user` |
| 用户 `pin` | `user` |

- `authority` 不是调用方随意传的字段；由 origin / 用户动作派生。
- `actor`（审计里的操作者）与 `authority`（谁授权这条记忆影响行为）分开：extractor 以 agent 身份写入用户原话时，`actor='agent'`、`authority='user'`。

### 4.2 权限矩阵

| 操作 | agent | user |
|---|---|---|
| create candidate | 允许（authority 派生） | 允许 |
| add_evidence | 允许 | 允许 |
| contest | 允许（发现冲突） | 允许 |
| update | 仅 authority='agent' 的记忆 | 允许 |
| confirm | 拒绝 | 允许 |
| reject / archive / forget | 拒绝 | 允许 |
| pin / unpin | 拒绝 | 允许 |
| supersede | 仅双方都是 authority='agent' | 允许；旧记忆 authority='user' 时必须 `confirmedByUser=true` |
| lift_rejection | 拒绝 | 允许 |

- 所有 mutation 的 `actor` 默认 `agent`；用户动作（confirm / reject / archive / forget / pin / unpin / lift / 用户 supersede）必须显式传 `actor='user'`，否则抛 `MemoryPermissionError`。默认不放权，避免 agent 侧漏传参数拿到用户权限。
- A 档 `user_stated` 直接 active，不需要 `confirm`；`confirm` 仍用于 candidate / contested 升级，或把 agent authority 的记忆升为 user。

### 4.3 敏感标记

- `sensitivity`：`normal` / `sensitive`；由 `memory-extract` 建议，你可改。
- `sensitive`：只本地；默认不进 eval；导出默认脱敏；不发给第三方；注入策略归 `memory-inject`（v1 模型供应商在外部，`sensitive` 一律不注入，含 pinned，见 [`memory-inject.md`](memory-inject.md) §2）。
- 不确定时标 `sensitive`（安全默认）。
- 审计表也在本地库；审计不通过开放接口返回，导出暂不包含审计。

## 5. 冲突、取代与拒绝值

1. 提取器发现新信息与某条 `active` 记忆冲突 → 新记忆先入 `candidate`，带 `supersedes_id` 提议。
2. 你在场 → 问「这条新信息是否取代旧结论？」附 diff；你确认才切换。
3. 你不在场 → 旧记忆保持 `active`；新记忆 `candidate`；下次会话浮出冲突。
4. 确认取代 → 旧 `superseded` + `superseded_at`；新 `active`；旧值写入 tombstone（`reason='superseded'`）。
5. 拒绝取代 → 新记忆 `archived` + tombstone（`reason='user_rejected'`）；旧不变。
6. 旧记忆 `authority='user'` 时，`supersede` 必须 `confirmedByUser=true` 且 `actor='user'`；agent actor 只能取代「双方都是 `authority='agent'`」的记忆。
7. 取代要求同 `scope`、同 `kind`、同 `subject`；旧记忆 pinned 时先 unpin。

### 5.1 rejected-value tombstone

`memory_rejections` 记录「这个值被用户拒绝 / 被取代 / 被遗忘过」，防止下一次抽取换个 id 把它洗白回来。

- 触发：
  - 用户 `reject` 候选 → `user_rejected`；
  - `supersede` 旧值 → `superseded`；
  - 用户 `forget` → `forgotten`。
- 匹配键：`(scope_type, scope_id, kind, subject_type, subject_id, normalized_value)`；只匹配 live（`lifted_at IS NULL`）。
- 归一化：NFKC + trim + 折叠空白 + lowercase；不做同义改写 / 向量相似度。
- 写入 `create` / `update` 前检查；命中则抛 `MemoryRejectedError`。
- `add_evidence` 触发的自动转正也检查 live tombstone：命中则保持 `candidate`，不复活被拒值。
- 只有用户能 `lift_rejection`；用户显式覆盖（`overrideRejection=true` + `actor='user'`）会在同事务内 lift 并留审计。
- 已知限制：换一种说法可以绕过归一化；语义级 tombstone 匹配延后（需要向量 / 模型，不进 v1）。

## 6. 检索边界

- `list` / `search` 默认只看 `scope_type='user', scope_id='owner'`；查 project / agent scope 必须显式传两个字段。
- `export` 默认导出全部 scope（导出是用户主动的全量动作），并在每条记录带 `scope_type` / `scope_id`。
- `search(query, filters)` 只返回候选 + 简单分数；不做 LLM 重排。
- `memory-inject` 负责最终排序、相关性阈值、token 硬上限；低于阈值或无命中 → 注入空。
- 注入时排除 `candidate` / `contested` / `superseded` / `archived`；`pinned` 单独走契约块。
- FTS5 中文检索（2026-11-30 M2-0 spike）：`node:sqlite` 的 SQLite 3.50.4 自带 FTS5，用 `tokenize='trigram'`；≥3 字查询走 FTS5，1–2 字中文或任一词 <3 字时整体回退 `LIKE`。实测 trigram 对 2 字中文（如「面试」）返回 0 条，必须回退；不引入 jieba / 向量依赖。
- `LIKE` 回退没有 BM25 分数，`search` 给中性分 0.5；真实语料召回待验证（**假设，待验证**）。
- FTS 分数按**本批最高分**归一化（最高分恒为 1.0），不是绝对相关性；注入阈值因此是相对过滤（见 [`memory-inject.md`](memory-inject.md) §3）。
- `get` / `list` 供 CLI 翻看、编辑、归档；`list_rejections` / `list_audit` 供审核与追溯。

## 7. 数据模型

```sql
memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- preference/fact/event/procedure
  content TEXT NOT NULL,
  origin TEXT NOT NULL,            -- user_stated/inferred/imported
  sensitivity TEXT NOT NULL DEFAULT 'normal', -- normal/sensitive
  scope_type TEXT NOT NULL DEFAULT 'user',    -- user/project/agent
  scope_id TEXT NOT NULL DEFAULT 'owner',     -- user:owner / project:<id> / agent:<name>
  authority TEXT NOT NULL DEFAULT 'agent',    -- user/agent
  pinned INTEGER NOT NULL DEFAULT 0,          -- 0/1
  subject_type TEXT,               -- goal/project/person/topic；可空
  subject_id TEXT,                 -- 逻辑外键
  importance INTEGER NOT NULL,     -- 1–10
  confidence REAL NOT NULL,        -- 派生/缓存，0–1
  status TEXT NOT NULL,            -- candidate/active/contested/superseded/archived
  supersedes_id TEXT REFERENCES memories(id), -- 取代哪条旧记忆；见 §7.2 partial unique index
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
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,        -- event log id / file path / URL
  observed_at TEXT NOT NULL,       -- 事实发生的日期，不是提取时间
  session_ref TEXT,                -- 用于「≥2 次独立会话」判定
  excerpt TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (memory_id, source_ref)   -- add_evidence 幂等：同一来源不重复挂
)

memory_rejections (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,        -- user/project/agent
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_type TEXT,               -- 与 subject_id 同时为空或同时非空
  subject_id TEXT,
  normalized_value TEXT NOT NULL,  -- NFKC + trim + 折叠空白 + lowercase
  reason TEXT NOT NULL,            -- user_rejected/superseded/forgotten
  rejected_at TEXT NOT NULL,
  lifted_at TEXT,
  lifted_by TEXT                   -- user/agent
)

memory_audit (
  id TEXT PRIMARY KEY,
  memory_id TEXT,                  -- 可空（如 lift_rejection）
  action TEXT NOT NULL,            -- create/update/add_evidence/confirm/contest/archive/forget/reject/supersede/pin/unpin/lift_rejection/feedback
  actor TEXT NOT NULL,             -- user/agent/system
  reason TEXT,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
)
```

约束：
- `kind` / `origin` / `status` / `sensitivity` / `scope_type` / `authority` / `reason` / `action` / `actor` / `feedback_score` 做 schema 校验。
- `supersedes_id` 用 partial unique index（`status IN ('candidate','active','contested')`）保证同时只有一条 live 取代者；被拒绝 / 归档的候选不永久占用槽位，用户可以再次提议。
- `memory_rejections` 用 partial unique index（`lifted_at IS NULL`）保证同一归一化值只有一条 live tombstone；lifted 记录保留为历史。
- `memory_audit` 由触发器拒绝重复 id 插入（含 `INSERT OR REPLACE`）/ UPDATE / DELETE，append-only；审计写入与状态变更同事务。
- `sensitivity='sensitive'` → 只本地；默认不进 eval；导出默认脱敏；不发给第三方。
- `evidence_count` 用查询算；`confidence` 在 evidence 或状态变化时按 §4 公式重算（含 archive / supersede），缓存值不手工写。
- `subject_type/subject_id` 可空；为空表示全局记忆。
- `scope_type/scope_id` 创建后不可改；取代必须同 scope。
- `pinned=1` 仅允许 `status='active'` 且 `authority='user'`；应用层守卫 + 测试，归档 / 取代前必须 unpin。
- 导出格式：JSONL（memories + evidence）+ Markdown（人类可读），带 `schema_version: 2`、scope、authority、pinned。

### 7.1 检索索引（M2-0 落地）

```sql
CREATE VIRTUAL TABLE memories_fts USING fts5(
  memory_id UNINDEXED,
  content,
  tokenize = 'trigram'
);

CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (memory_id, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER memories_fts_update AFTER UPDATE OF content ON memories BEGIN
  DELETE FROM memories_fts WHERE memory_id = old.id;
  INSERT INTO memories_fts (memory_id, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE memory_id = old.id;
END;
```

- `memories.id` 是 TEXT 主键，不适合 external-content 的整数 rowid；用独立 FTS 表 + `memory_id` 回表。
- 触发器同步，应用层不手工维护索引。

### 7.2 治理索引与迁移（M2-1，normative）

```sql
CREATE INDEX memories_scope_status
  ON memories(scope_type, scope_id, status, kind);

CREATE INDEX memories_pinned
  ON memories(pinned, status)
  WHERE pinned = 1;

CREATE UNIQUE INDEX memory_rejections_live
  ON memory_rejections(
    scope_type,
    scope_id,
    kind,
    COALESCE(subject_type, ''),
    COALESCE(subject_id, ''),
    normalized_value
  )
  WHERE lifted_at IS NULL;

CREATE TRIGGER memory_audit_no_replace
BEFORE INSERT ON memory_audit
WHEN EXISTS (SELECT 1 FROM memory_audit WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'memory_audit is append-only');
END;
CREATE TRIGGER memory_audit_no_update
BEFORE UPDATE ON memory_audit BEGIN
  SELECT RAISE(ABORT, 'memory_audit is append-only');
END;
CREATE TRIGGER memory_audit_no_delete
BEFORE DELETE ON memory_audit BEGIN
  SELECT RAISE(ABORT, 'memory_audit is append-only');
END;
```

- v2 → v3 迁移：`ALTER TABLE memories ADD COLUMN` 加 `scope_type` / `scope_id` / `authority` / `pinned`；既有行默认 `user:owner`，`origin='user_stated'` 的行 `authority` 回填 `user`；新建 `memory_rejections` / `memory_audit` 与索引、触发器。
- `ALTER TABLE` 不能加表级 CHECK；`pinned` 与状态 / authority 的一致性由应用层守卫 + 单测保证，枚举 CHECK 在列上。
- `memories_fts` 触发器不在迁移中重建；v3 只加列，不动 content 同步。

### 7.3 落地约束（M2-0 / M2-1，normative）

- `CHECK`：`kind` / `origin` / `sensitivity` / `status` / `subject_type` / `scope_type` / `authority` 枚举；`importance` 1–10；`confidence` 0–1；`feedback_score` -1/0/1；`content` 1–200 字；`source_ref` 1–500；`excerpt` ≤500；`subject_type` / `subject_id` 同时为空或同时非空；`scope_id` 1–200；`normalized_value` 1–500；审计 `reason` ≤500。
- `memory_evidence.memory_id` 外键 `ON DELETE CASCADE`；`UNIQUE(memory_id, source_ref)` 支撑 `add_evidence` 幂等。
- 敏感读取边界：`get` / `list` / `search` 默认对 `sensitive` 内容、`subject_id`、excerpt、source_ref、session_ref 脱敏；显式 `includeSensitive` 才返回原文。导出同 §7 约束（JSONL 的 `subject_id` 一并置空，Markdown 的 subject 脱敏）。
- 审计快照可能包含敏感正文；审计只在本库、只经本地 CLI / 认证 RPC 读取，不进入导出 / 开放接口 / eval。

## 8. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `memory-extract` | 写记忆 + `memory_evidence` + `sensitivity` + `scope`；创建前查 tombstone；不直接改状态；状态由 store 转正策略决定（`user_stated` 可直接 active）；不写 user authority |
| `memory-inject` | 读 `active` + `pinned`（按 scope）；排序、相关性阈值、token 预算归它；sensitive 只在私有上下文 |
| `mastery` | 读 `source_ref`；`procedure` 记忆是 K2 素材，不是 K2 证据 |
| `coach-goals` | 目标实体在 coach 侧；memory-store 可存「关于目标的事实」，不复制 goal 表 |
| `eval-harness` | 读 counts / feedback / trace；不写记忆；sensitive 不进 eval |
| `profile-serve` | v1.x 只读导出；不写；sensitive 一律不返回 |
| L1 项目共识 | `AGENTS.md` / `docs/` 由 git 管理；memory-store 不复制项目规则，只存个人记忆 |

## 9. v1 范围与延后

**v1 做**：四类记忆；`memory_evidence` 多证据；origin/confidence；candidate 审核；A 方案取代；`sensitivity` 标记；scope（user/project/agent）；authority / pinned；rejected-value tombstone；append-only audit；转正分层（`user_stated` 直接 active；`inferred` preference/procedure 人工确认；`inferred` fact/event 证据转正）；低价值候选 30 天自动归档；FTS5 trigram 检索 + 短查询 LIKE 回退；JSONL/Markdown 导出（敏感默认脱敏）。

**v1.x 延后**：向量检索；语义级 tombstone 匹配（同义改写）；自动实体抽取/知识图谱；多源冲突可视化；记忆健康度评分；批量导入旧笔记的实体对齐；审计导出 / 可视化；多用户 / 团队 scope。

**待验证（假设）**：
- trigram + LIKE 回退在真实语料上的召回够用（2026-11-30 spike 只验证机制，未验证语料）；
- `user_stated` 直接 active 的误记率可接受；
- 30 天 / importance 3 的低价值候选归档阈值合适；
- 周报只列异常是否真的把审核压到每周 10 分钟内；
- `inferred` 的 0.3×日期数 置信度公式符合直觉；
- `used_count` 作为代理指标与人工命中率的相关性可接受；
- tombstone 归一化能挡住大部分「换 id 复活」，但挡不住同义改写；
- 20 条 pinned 上限是否合适；
- `memory-inject` 的相关性阈值（初始 0.35）是否既能挡无关记忆又不漏真正相关的。

## 10. 示例

```
直接陈述：你说「面试时不喜欢被问八股」→ kind=preference, origin=user_stated,
      authority=user, status=active, confidence=1.0, scope=user:owner,
      subject=interview
      （user_stated + normal + 非 supersede 直接生效；错了再 contest / forget）

候选：agent 从三次对话推断「你晚上更容易进入深度工作」→ kind=preference,
      origin=inferred, authority=agent, evidence=3 个不同日期, confidence=0.9；
      status 仍是 candidate（inferred preference 不自动转正），等你确认

取代：旧「目标岗位是后端」→ 新「目标岗位是 AI 产品」
      新记忆 candidate + supersedes_id=旧；你确认后旧 superseded，新 active；
      旧值「目标岗位是后端」写入 tombstone，下次抽取不能再复活

拒绝：候选「你更喜欢用 Python」→ 你 reject → archived + tombstone(user_rejected)；
      之后同一 scope / kind / subject 下再抽到同一句 → MemoryRejectedError

契约：「方案先给取舍，不要直接改代码」→ preference, user_stated,
      已 active；pin → authority=user + pinned=1；
      memory-inject 每轮单独注入；归档 / 取代前必须先 unpin

procedure：「面试前先写三个项目故事并录音回听」→ kind=procedure,
      user_stated → active；inferred → candidate（等用户确认）
      它只是 K2 素材；要算 K2，仍需闭卷讲清为什么这三个故事、怎么讲
```

## 11. 变更记录

- 2026-12-06（v0.6）：敏感注入表述对齐。§4.3 不再重复注入策略，改为指向 `memory-inject.md` §2：v1 模型供应商在外部，`sensitive` 一律不注入（含 pinned）；与 `DOMAIN.md` 不变量 #8 一致。§6 补 search 分数口径：BM25 按本批最高分归一化，最高分恒为 1.0，不是绝对相关性。无 schema / 状态机变更。
- 2026-11-23：memory-store 节对齐。决定：四类记忆；`memory_evidence` 多证据 + `observed_at`/`session_ref`；`origin` + confidence 规则；candidate 转正（你确认或 ≥2 次独立会话）；A 方案取代（不静默覆盖）；FTS5 检索，排序归 inject；`used_count` 为代理指标；导出 JSONL + Markdown。
- 2026-11-25：加 `sensitivity`（normal/sensitive）。决定：敏感记忆只本地、默认不进 eval、导出默认脱敏；由 `memory-extract` 建议、用户可改；不确定按 sensitive。
- 2026-11-30：M2-0 落地口径。决定：FTS5 `trigram` + 短查询 `LIKE` 回退（SQLite 3.50.4 实测）；带 `supersedes_id` 的候选不自动转正，必须 `supersede` 确认；`supersedes_id` 从列级 UNIQUE 改为 partial unique index（拒绝 / 归档的候选不占用槽位）；修正 §10 示例中 user_stated 直接 active / 3 个日期即 active 与状态机不一致；导出默认脱敏 content / excerpt / source_ref；归档被 live 取代候选挡住（避免候选死锁）；`confidence` 在状态变化时也重算；导出 Markdown 字段压成单行防换行注入。
- 2026-12-01：M2-1 治理层。决定：加 `scope_type/scope_id`（user/project/agent，读默认 user:owner）；加 `authority`（user/agent，由 origin / 用户动作派生）与 `pinned`（仅用户、最多 20 条、常驻注入）；加 `memory_rejections` rejected-value tombstone（NFKC + trim + 折叠空白 + lowercase，live 唯一，用户可 lift / override）；加 `memory_audit` append-only 变更审计（触发器拒绝 UPDATE/DELETE）；`preference`/`procedure` 不再自动转正，只能用户确认；`fact`/`event` 保留 ≥2 独立会话 / 14 天自动转正；`archive` 不写 tombstone，`forget` / `reject` / `supersede` 写；`supersede` 要求同 scope，旧值写 tombstone；agent 不能编辑 / 归档 / pin 用户授权记忆；导出 schema_version 升 2，带 scope / authority / pinned。
- 2026-12-01（v0.5）：转正分层再修订。决定：`user_stated` + normal + 非 supersede 直接 active；`inferred` preference/procedure 仍只能用户确认；`inferred` fact/event 保留 ≥2 会话 / 14 天；sensitive / supersede / imported 留 candidate；新增 `archiveStaleCandidates`（30 天、importance ≤3、agent authority、normal、无 supersede，归档不写 tombstone，actor=system）；审核分 A/B/C/D 档，周报只列异常，D 档对话内确认；周报 / 对话确认 UI 归 M2-1b / M2-3。补充：`add_evidence` 自动转正也检查 live tombstone；30 天按 `created_at` 严格大于判定且 `add_evidence` 不重置；低价值 D 档同样归档。
