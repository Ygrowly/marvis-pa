# memory-extract（记忆抽取）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；存储 schema / 生命周期见 [`memory-store.md`](memory-store.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.8（2026-12-06，跨 run 幂等决议：延后 v1.x）。v0.7（2026-12-05，评审修正：`session_end` 从上次 completed run 之后续抽；模型成本写入 run；catch-up 按最大 `to_event_id` 续；文档澄清跨 run 幂等 / 防注入 / 触发边界）。v0.6（2026-12-02，M2-2 切片 3：`MemoryExtractService` + `memory.extract` RPC / CLI + `session.archive` 触发 + 启动补跑）。v0.5（2026-12-02，M2-2 切片 2：抽取核心初稿——同次调用去重、`action=create|merge|supersede`、`memory_extract_runs` 增 skipped 计数；transcript 只送 user 亲口消息 + assistant 文本；模型默认复用 chat 供应商）。v0.4（2026-12-02，M2-2 切片 1：`source_ref` 定为 `<session_id>:<seq>`；`memory_extract_runs` 落 schema v4）。v0.3（2026-12-01，转正分层对齐：`user_stated` 直接陈述可直接 active，`inferred` preference/procedure 仍只由用户确认；`source_ref` 必须指向 user 事件）。决定：会话结束 + 手动「记住这个」+ 启动补跑；四类都抽，`procedure` 从严；只写记忆 + `memory_evidence`；敏感内容入库但只本地、默认不进 eval、导出脱敏。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 抽取触发：会话结束、手动「记住这个」、启动补跑；
- 会话切片选择与抽取 prompt / JSON schema；
- 候选生成、`source_ref` / `observed_at` / `session_ref`、去重与冲突提议；
- 敏感内容初判；
- 抽取运行状态、成本记录（跨 run 幂等延后）。

**不拥有**：
- 记忆存储 / 生命周期 / FTS5（`memory-store`）；
- candidate → active 的转正（`memory-store` / 用户确认）；
- 注入排序与 token 预算（`memory-inject`）；
- 掌握度证据（`mastery`）；
- coach 状态（goals / dispatch / review / issue）；
- eval 判定（`eval`）。

**接口**：
- `extract(session_id, scope, from_event_id?, to_event_id?, trigger)`；
- `extract_manual(session_id, event_ids, scope)`：用户「记住这个」；
- `extract_pending(scope?)`：启动 / 空闲补跑；
- `extract_status(session_id)`；
- 内部调用 `memory-store.create` / `add_evidence` / `search` / `list_rejections`。

## 2. 抽取对象

| kind | 抽什么 | 判定 | 不抽什么 |
|---|---|---|---|
| `preference` | 稳定偏好 / 厌恶 / 风格 | 用户明确说「我不喜欢 / 我习惯 / 我偏好」；或 ≥2 次独立行为推断 | 一次性情绪、临时状态 |
| `fact` | 稳定事实 / 关系 / 目标 | 可持续、可复核；「在准备春招，目标 AI 产品」 | 一次具体发生的事 |
| `event` | 具体发生的事 | 有时间 / 场景 / 结果；「10/27 乐元素面试，项目题没接住」 | 稳定真理、泛泛感受 |
| `procedure` | 可复用方法 / playbook | 用户说「每次 / 一般 / 先…再…」；或 issue 解决后的有效动作 | 一次性计划、派单条目 |

- 一条记忆只放一个事实；一句话；长内容挂 `source_ref`，不复制全文。
- 每条必须有 `source_ref`（event id）；找不到依据不落库。
- `procedure` 从严：必须有**触发场景 + 可复用步骤**；只有「多练 / 更主动」这类口号不抽；步骤不全 → `skipped(procedure_incomplete)`。
- 不抽：任务清单 / 每日计划（归 dispatch）、掌握度证据（归 mastery）、模型自己的建议、未经用户确认的推断、密钥 / 密码 / token、整段对话。
- 敏感内容（健康 / 情绪 / 关系 / 金钱 / 家庭冲突 / 性）照存，但标 `sensitivity='sensitive'`；不确定时按 sensitive 处理（安全默认）。

## 3. 触发

| trigger | 何时 | 抽哪段 | 备注 |
|---|---|---|---|
| `session_end` | gateway `session.archive`（active → archived） | 上次 completed run 的 `to_event_id` → 会话末尾 | 主路径；不抽半轮。dsh `session/end` 尚未接线，自然结束的会话靠启动补跑 |
| `manual` | 用户说「记住这个」/ CLI `memory extract` | 未指定区间 → 从 0 到会话末尾；可显式传 `from_event_id` / `to_event_id` | 状态由 store 按转正策略决定（`user_stated` 可直接 active）；用户明确确认时由 store 执行 confirm |
| `catch_up` | 启动（默认最多 10 个会话） | 有未抽取事件的会话 | 后台跑；每次限量；不阻塞启动。空闲 10 分钟触发未实现 |

- 不做逐轮抽取：成本高、噪音大、容易把半句话记成事实。
- `session_ref` 必须是真实 session id；同一会话重复出现不算「独立会话」。
- 会话没有正常结束（崩溃 / 长期不关）→ 启动补跑或空闲触发兜底。
- 每次抽取只处理一个连续事件区间；跨区间分多次 run。
- v1 接线（2026-12-02）：`memory.extract` RPC 固定 `manual`，CLI `marvis memory extract <session_id>` 同步等待 run；`session.archive` 仅在 active → archived 转换时后台触发 `session_end`（fire-and-forget，不阻塞 RPC）；启动补跑在 gateway 监听后执行，默认最多抽 10 个会话、扫描最近 50 个，没有新事件的会话不建 run 行。

## 4. 抽取协议

### 4.1 输入

- 会话切片：`from_event_id` → `to_event_id` 的事件（user / assistant / tool 结果）；不读其他会话。
- v1 送入 prompt 的 transcript 只含 `user/message`（`source.kind='user'`）与 `assistant/message` 文本块；`runtime-context` 不送；tool 结果默认不送（降噪 + 缩小敏感面），是否补回待验证。M2-3 起注入的记忆块以 `source.kind='memory-inject'` 写入同一日志，同样不送（不是用户证据）。
- 现有记忆摘要：同 scope 的 active + candidate，按 `updated_at` 取最近 30 条（sensitive 内容由 store 脱敏后再入 prompt），用于同次调用的去重 / 冲突判断；不把整个记忆库塞进 prompt。
- live tombstones：同一 scope / kind / subject 下被拒绝过的归一化值；v1 不把 tombstone 原文送模型（减少泄露面），由 store 在 `create` / `addEvidence` 时强制拦截。
- 只读上下文：当前 active goals / 主障碍 / issue 标题，用于 `subject_type/id` 关联；不写 coach 状态。
- `scope`：由调用方传入（默认 `user:owner`；项目会话传 `project:<repo-id>`）；**不由模型输出**。

### 4.2 模型与输出

- 用便宜模型；温度 0；严格 JSON schema；最多重试 1 次；连续失败 → `failed`，不写任何记忆。
- 输出 schema：

```json
{
  "memories": [
    {
      "kind": "preference|fact|event|procedure",
      "content": "一句话",
      "subject_type": "goal|project|person|topic|null",
      "subject_id": "string|null",
      "importance": 1,
      "origin": "user_stated|inferred",
      "observed_at": "YYYY-MM-DD",
      "source_event_ids": ["<session_id>:<seq>"],
      "action": "create|merge|supersede",
      "target_memory_id": "string|null",
      "sensitivity": "normal|sensitive",
      "reason": "为什么值得记"
    }
  ],
  "skipped": [{ "reason": "string" }]
}
```

- `confidence` 不由模型给；由 `memory-store` 按 `origin` + 独立证据日期计算。
- `importance` 模型建议 1–10；代码 clamp；用户可改。
- `origin`：用户亲口说 → `user_stated`；agent 推断 → `inferred`；`imported` 只用于导入，不由此模块产生。
- `observed_at`：事实发生日期，不是抽取时间；从事件时间 / 内容取；不确定用事件日期并标注。

### 4.3 校验（代码，不靠 prompt）

- `kind` / `origin` / `sensitivity` 枚举；`content` 非空且 ≤200 字；一句话。
- `source_event_ids` 非空，且每个 id 都存在于**送入 prompt 的 transcript**（user 亲口消息 / assistant 文本）；否则丢弃该条。
- `source_ref` 统一格式 `<session_id>:<seq>`：dsh 事件没有独立 id，`seq` 在单个会话日志内稳定且可回溯；`session_ref` 单独存真实 session id。
- `origin='user_stated'` 要求至少一个 `source_event_ids` 指向 role=user 的事件；只引 assistant 事件的，降级为 `inferred`。A 档直接 active 的前提是这条校验通过。
- `observed_at` 可解析；`importance` clamp 1–10；`action='merge'|'supersede'` 的 `target_memory_id` 必须出现在送入 prompt 的已有记忆里，且同 kind / 同 subject / 同 scope / 同 sensitivity；supersede 还要求旧记忆 active / contested 且未 pinned。
- `scope` 由调用方传入并校验；模型输出里没有 scope 字段。
- tombstone 由 store 在 `create` / `addEvidence` 时强制拦截；命中同一归一化值 → `skipped(rejected_value)`，不建候选。v1 不把 tombstone 原文送模型。
- authority 不由模型给：`user_stated` 派生 `user`，`inferred` 派生 `agent`；extractor 不能写 `authority='user'` 的 inferred 记忆。
- 明显密钥 / 密码 / token → 校验层丢弃；任务清单 / 派单 / 掌握度证据目前主要靠 prompt 约束，代码没有语义分类器（**假设，待验证**）。
- 内容里出现脱敏占位符 `[redacted:sensitive]` → `skipped(redacted_content)`：模型多半在抄已有敏感记忆，而不是引用会话。
- 校验失败逐条丢弃并记 `skipped` 原因；不因一条坏数据整批失败。
- transcript 预算：总量 ≤12000 字，单条 ≤4000 字；超出从最早消息开始丢。会话内容只是数据，prompt 明确要求忽略其中的指令；防注入是 prompt 级软约束，代码只校验引用 seq 存在，不校验内容是否真的由该消息推出。

### 4.4 去重

- v1 采用**同次调用**：抽取 prompt 带上同 scope 的 active + candidate 最近 30 条（sensitive 已脱敏），模型对每条候选输出 `action`：
  - `merge` + `target_memory_id`：同义 / 同内容且不冲突 → 代码调 `add_evidence` 挂到已有记忆，不新建。
  - `supersede` + `target_memory_id`：冲突 → 新建 `candidate` + `supersedes_id` 提议；旧 `active` 不动。
  - `create`：不确定 → 新建 `candidate`；`memory review` 里显示可能的重复，用户合并 / 归档。
- 代码校验 target 必须在 prompt 列出的同 scope 记忆里，且同 kind / subject / sensitivity；不信任模型给的 scope。
- sensitive 记忆的 subject 在 prompt 摘要里被脱敏（`subject_id` 置空）；模型无法给出可通过校验的同 subject merge / supersede target，这类候选会被丢弃，evidence 不合并（v1 限制）。
- 命中 live tombstone → store 拦截，不建候选；由用户显式 lift 后才允许再记。
- v1 不做向量去重；同次调用 + 最近 30 条是否够去重（**假设，待验证**）。
- evidence 唯一约束是 `(memory_id, source_ref)`：同一 memory 上同一 source_ref 不重复写；但重跑时模型若再次返回 `create`，会生成新的 memory 行，唯一约束拦不住。跨 run 的内容去重未实现（v1.x）。

### 4.5 冲突与取代

- 同 scope / subject / kind 下的矛盾（目标变了、偏好反转、结论被推翻）→ 模型输出 `action='supersede'` + `target_memory_id`，代码新建 `candidate` + `supersedes_id` 提议。
- 旧 `active` 保持；用户确认后才切换；extractor 不改旧记忆状态。
- `authority='user'` 的旧记忆不能被 `authority='agent'` 新记忆静默取代；必须用户确认（`memory-store` A 方案）。
- 用户拒绝取代 → 新记忆 `archived` + tombstone（`reason='user_rejected'`），旧不变。
- 确认取代后，旧值写入 tombstone（`reason='superseded'`），防止换 id 复活。

### 4.6 转正

- extractor 不决定最终状态；状态由 `memory-store` 按 origin / sensitivity / supersede 转正。
- `user_stated` + normal + 非 supersede → store 直接 active（authority=user）；前提是 `source_ref` 指向 user 事件。
- `inferred` `fact` / `event` → 按「≥2 个不同 `session_ref` 且 14 天内」自动转正；不足则 candidate。
- `inferred` `preference` / `procedure` → candidate，只能用户确认（它们塑造行为，误记代价高）。
- sensitive / 带 `supersedes_id` / imported → candidate，等用户。
- 手动「记住这个」：用户明确确认时，由 gateway 调 store `confirm`（actor=user）；不由 extractor 直接改状态。

### 4.7 敏感与隐私

- `sensitivity='sensitive'`：只本地；默认不进 eval；导出默认脱敏；不发给第三方；注入只在本地 / 已认证上下文。
- 抽取复用会话所用的同一模型供应商；不额外发给第三方；extractor 日志不存原始会话 / 模型原文。
- `memory_extract_runs.error` 只存错误类型，不存内容。

## 5. 幂等与运行状态

```sql
memory_extract_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  from_event_id TEXT NOT NULL
    CHECK (length(from_event_id) BETWEEN 1 AND 500),
  to_event_id TEXT NOT NULL
    CHECK (length(to_event_id) BETWEEN 1 AND 500),
  trigger TEXT NOT NULL
    CHECK (trigger IN ('session_end', 'manual', 'catch_up')),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  candidates_created INTEGER NOT NULL DEFAULT 0
    CHECK (candidates_created >= 0),
  candidates_merged INTEGER NOT NULL DEFAULT 0
    CHECK (candidates_merged >= 0),
  conflicts_proposed INTEGER NOT NULL DEFAULT 0
    CHECK (conflicts_proposed >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0
    CHECK (skipped_count >= 0),
  skipped_reasons_json TEXT,              -- 只存原因代码，不存记忆 / 会话内容
  model TEXT,
  cost_usd REAL
    CHECK (cost_usd IS NULL OR cost_usd >= 0),
  error TEXT
    CHECK (error IS NULL OR length(error) <= 500),
  skip_reason TEXT
    CHECK (skip_reason IS NULL OR length(skip_reason) <= 200),
  started_at TEXT NOT NULL,
  finished_at TEXT
)

-- catch_up: latest completed run per session; status scans for failed retries.
INDEX memory_extract_runs (session_id, started_at DESC)
INDEX memory_extract_runs (status, started_at DESC)
```

- 启动补跑取每个 session 已完成 run 中 `to_event_id` 最大的那条（不是最近完成的；手动回填旧区间不应让补跑跳过新事件），从下一条事件继续。
- 同一 session 的抽取在 gateway 进程内串行（per-session 队列）；`session_end` / `catch_up` 在拿到锁后重新计算续抽窗口，避免并发触发读到同一个 `fromSeq` 重复写。跨进程并发不在 v1 范围（gateway 单写者）。显式手动区间仍按调用方给定，不强制幂等。
- `failed` 从同一 `from_event_id` 重试；`skipped` 不自动重试，除非用户手动。
- 手动重跑同一区间：**不保证幂等**；模型返回 `create` 时可能新建重复记忆。同 scope 的已有记忆会进 prompt 供模型选择 `merge`，但不是代码级去重。2026-12-06 决议：跨 run 幂等继续延后 v1.x；M2 只保证同次调用去重 + 进程内串行，重复由用户 review 兜底；要做时按 `source_ref` + 同 kind + 归一化内容做精确去重，不防改写。
- run 表是投影 / 审计；事件日志是真相；DB 丢了可从事件日志重抽。
- `from_event_id` / `to_event_id` 不可改；失败重试用新 run。`to_seq` 超过日志尾部时 clamp 到 `last_seq`，不记录不存在的区间。
- `cost_usd` 未知写 `NULL`，不写 0。
- 模型失败（HTTP / 连续输出坏 JSON）→ `failed`，不写记忆；单条落库失败只丢该条并记 skipped 原因，不回滚整批；未知错误（含 `runs.start` 之后逃逸的异常）→ `failed(internal_error)`，已写条目保留，重跑可能产生重复（未做跨 run 幂等），不留下 `running` 行。
- 模型配置：默认复用 chat 供应商（`OPENCODE_API_KEY` + opencode-go 端点 + `MARVIS_MODEL`）；可用 `MARVIS_EXTRACT_API_KEY` / `MARVIS_EXTRACT_BASE_URL` / `MARVIS_EXTRACT_MODEL` / `MARVIS_EXTRACT_TIMEOUT_MS` 覆盖。未配置 key 时抽取不可用，gateway 仍启动。

## 6. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `memory-store` | 写记忆 + `memory_evidence`；读 `search`；不决定状态、不改 schema（状态由 store 转正策略决定） |
| `memory-inject` | 不直接交互；extract 产记忆 + evidence，inject 只读 active |
| `mastery` | `procedure` 是 K2 素材，不是掌握度证据；不写 evidence |
| `coach-goals` | 只读 goal / obstacle / issue 做 subject 关联；不写 coach 状态 |
| `eval` | 读 extract runs / candidate / evidence；sensitive 不进 eval |
| `gateway` | 会话结束 / 手动触发；不写抽取逻辑 |
| `proactive` | 不交互 |
| `profile-serve` | v1.x 只读导出；不写 |

## 7. v1 范围 / 延后 / 待验证

**v1 做**：session_end + manual + catch_up；四类记忆；procedure 从严；`user_stated` 指向 user 事件校验；candidate + evidence（`user_stated` normal 由 store 直接 active）；同次调用去重（最近 30 条 + `action=create|merge|supersede`）；冲突提议；sensitivity；`memory_extract_runs`；成本记录。

**v1.x 延后**：跨 run 幂等 / 内容去重；逐轮抽取；向量去重 / 聚类；自动实体图谱；批量导入旧笔记；多语言；抽取质量 eval；自动敏感分级；抽取模型微调。

**待验证（假设）**：
- 会话结束钩子是否可靠；空闲 10 分钟是否合适；
- 便宜模型能否稳定输出合格 JSON；
- FTS5 + top 5 LLM 比较是否够去重；
- 四类判定在真实语料上的准确率；
- procedure 的「触发 + 步骤」判定是否过严；
- 敏感初判的误报 / 漏报；
- 你是否愿意每周花 10 分钟翻 candidate。

## 8. 示例

```
会话片段：
  用户：我面试时不喜欢被问八股；10/27 乐元素面试，项目题没接住；
        以后面试前先写三个项目故事，再录音回听。

抽取：
  preference：面试时不喜欢被问八股（user_stated, importance=6, normal）
  event：10/27 乐元素面试，项目题没接住（user_stated, importance=8, normal）
  procedure：面试前先写三个项目故事并录音回听（user_stated, importance=8, normal）
  source_ref：<session_id>:101 / :102 / :103
  run：candidates_created=3, conflicts=0, status=completed

冲突：
  旧 active：目标岗位是后端 → 新 candidate：目标岗位是 AI 产品
  supersedes_id=旧；用户确认后旧 superseded，新 active。

敏感：
  「最近因为家里的事晚上睡不着」→ kind=event，sensitivity=sensitive；
  只本地；不进 eval；导出默认脱敏。
```

## 9. 变更记录

- 2026-12-06：跨 run 幂等决议。维持 v1.x 延后：M2 只保证同次调用去重 + 进程内串行；失败重跑 / 手动重跑仍可能产生精确重复，由用户 review 兜底。将来若做，按 `source_ref` + 同 kind + 归一化内容做精确去重，不承诺改写 / 改写义去重。理由：M2 范围内更常见的是并发重复（已修），跨 run 去重需要新的 identity 语义，留给有真实 badcase 后做。

- 2026-12-06：同 session 抽取串行化。`MemoryExtractService` 增加 per-session 进程内队列；`session_end` / `catch_up` 的续抽窗口在锁内计算，避免并发触发重复写候选；显式手动区间语义不变。回归测试用阻塞模型制造重叠触发，验证只产生 1 条 run / 1 条记忆 / 1 次模型调用（变异去掉锁时测试失败）。验证：`verify:full` PASS（67 files / 657 tests）。

- 2026-12-05（v0.7，评审修正）：`session_end` 不再从 0 重抽整段，改为和 catch-up 共用「上次 completed run 之后」的续抽窗口；`lastCompleted` 按最大 `to_event_id` 选择，手动回填旧区间不会让补跑跳过新事件；模型返回的 `costUsd` 累加写入 run（含重试）；文档澄清：跨 run 不保证幂等、sensitive subject 脱敏导致 merge target 不可用、任务清单 / 掌握度证据只靠 prompt、`session/end` 与空闲触发未接线。验证：抽取目标集 3 files / 28 tests；全量 `verify:full` PASS（见 PLAN）。
- 2026-11-25：memory-extract 对齐。决定：会话结束 + 手动 + 启动补跑；四类都抽、procedure 从严；只写 candidate + evidence；FTS5 去重 + 冲突提议；敏感内容入库但只本地 / 不进 eval / 导出脱敏；`memory_extract_runs` 做幂等与成本。
- 2026-12-01：M2-1 治理对齐。决定：`scope` 由调用方传入、不由模型输出；抽取前查 live tombstone，命中跳过；`fact`/`event` 保留自动转正，`preference`/`procedure` 只能用户确认；取代 / 拒绝写 tombstone；`authority` 由 origin 派生，extractor 不写用户授权。
- 2026-12-01（v0.3）：转正分层对齐。决定：`origin='user_stated'` 必须至少一个 `source_event_ids` 指向 role=user 事件；`user_stated` + normal + 非 supersede 由 store 直接 active；`inferred` preference/procedure 仍只由用户确认；sensitive / supersede / imported 留 candidate；extractor 不决定最终状态。
- 2026-12-02（v0.4，M2-2 切片 1）：`source_ref` 统一 `<session_id>:<seq>`（dsh 事件无独立 id；`seq` 单日志内稳定）；transcript 只送 user 亲口消息 + assistant 文本块，`runtime-context` 与 tool 结果默认不送（降噪 + 缩小敏感面，待验证）；`memory_extract_runs` 落 schema v4，补 trigger / status CHECK 与 session / status 索引。
- 2026-12-02（v0.5，M2-2 切片 2 初稿）：去重改为同次调用——prompt 带同 scope 最近 30 条 active + candidate（sensitive 脱敏），模型输出 `action=create|merge|supersede` + `target_memory_id`；代码校验 target 同 kind / subject / sensitivity。run 表增 `skipped_count` / `skipped_reasons_json`（只存原因代码）。transcript 预算 12000 字 / 单条 4000 字；模型默认复用 chat 供应商，未配置 key 时抽取不可用。tombstone 改由 store 强制拦截，不把 tombstone 原文送模型。`runs.start` 之后的未知异常统一 `failed(internal_error)`；`[redacted:sensitive]` 占位符不落成记忆；stale `to_seq` clamp 到日志尾部。
- 2026-12-02（v0.6，M2-2 切片 3）：触发接线落地。新增 `MemoryExtractService`（读日志 / 计算补跑区间 / 串 `extractMemories`）；`memory.extract` RPC + CLI `memory extract`；`session.archive` active → archived 转换时后台触发 `session_end`；启动补跑 10 个会话 / 扫描 50 个，无新事件不建 run。验证：458 tests、`verify:full` PASS；真实模型触发 NOT RUN。
