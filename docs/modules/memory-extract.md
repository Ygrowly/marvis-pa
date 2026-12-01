# memory-extract（记忆抽取）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；存储 schema / 生命周期见 [`memory-store.md`](memory-store.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.3（2026-12-01，转正分层对齐：`user_stated` 直接陈述可直接 active，`inferred` preference/procedure 仍只由用户确认；`source_ref` 必须指向 user 事件）。决定：会话结束 + 手动「记住这个」+ 启动补跑；四类都抽，`procedure` 从严；只写记忆 + `memory_evidence`；敏感内容入库但只本地、默认不进 eval、导出脱敏。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- 抽取触发：会话结束、手动「记住这个」、启动补跑；
- 会话切片选择与抽取 prompt / JSON schema；
- 候选生成、`source_ref` / `observed_at` / `session_ref`、去重与冲突提议；
- 敏感内容初判；
- 抽取运行状态、幂等、成本记录。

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
| `session_end` | dsh `session/end` 或 gateway `session.archive` | 上次 completed run 的 `to_event_id` → 会话末尾 | 主路径；不抽半轮 |
| `manual` | 用户说「记住这个」/ CLI `memory extract` | 当前 turn 或用户指定 event ids | 状态由 store 按转正策略决定（`user_stated` 可直接 active）；用户明确确认时由 store 执行 confirm |
| `catch_up` | 启动 / 空闲（默认 10 分钟无事件） | 有未抽取事件的会话 | 后台跑；每次限量；不阻塞启动 |

- 不做逐轮抽取：成本高、噪音大、容易把半句话记成事实。
- `session_ref` 必须是真实 session id；同一会话重复出现不算「独立会话」。
- 会话没有正常结束（崩溃 / 长期不关）→ 启动补跑或空闲触发兜底。
- 每次抽取只处理一个连续事件区间；跨区间分多次 run。

## 4. 抽取协议

### 4.1 输入

- 会话切片：`from_event_id` → `to_event_id` 的事件（user / assistant / tool 结果）；不读其他会话。
- 现有记忆摘要：按关键词 / subject 取 top 5（active + candidate），**限定同一 scope**，用于去重与冲突；不把整个记忆库塞进 prompt。
- live tombstones：同一 scope / kind / subject 下被拒绝过的归一化值，用于预检；抽取结果命中就直接跳过，不建候选。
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
      "source_event_ids": ["evt_..."],
      "supersedes_id": "string|null",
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
- `source_event_ids` 非空，且每个 id 都存在于该会话事件日志；否则丢弃该条。
- `origin='user_stated'` 要求至少一个 `source_event_ids` 指向 role=user 的事件；只引 assistant / tool 事件的，降级为 `inferred` 或丢弃。A 档直接 active 的前提是这条校验通过。
- `observed_at` 可解析；`importance` clamp 1–10；`supersedes_id` 必须存在且同 subject / kind / scope。
- `scope` 由调用方传入并校验；模型输出里没有 scope 字段。
- 创建前用 `memory-store.list_rejections` / 内部预检查 live tombstone；命中同一归一化值 → `skipped(rejected_value)`，不建候选。
- authority 不由模型给：`user_stated` 派生 `user`，`inferred` 派生 `agent`；extractor 不能写 `authority='user'` 的 inferred 记忆。
- 明显密钥 / 密码 / token → 丢弃；任务清单 / 派单 → 丢弃；掌握度证据 → 丢弃。
- 校验失败逐条丢弃并记 `skipped` 原因；不因一条坏数据整批失败。

### 4.4 去重

- 对每条候选，用 `memory-store.search`（FTS5 + subject，**同一 scope**）取 top 5（active + candidate）：
  - 同义 / 同内容且不冲突 → 调 `add_evidence` 挂到已有记忆，不新建。
  - 冲突 → 新建 `candidate` + `supersedes_id` 提议；旧 `active` 不动。
  - 不确定 → 新建 `candidate`；`memory review` 里显示可能的重复，用户合并 / 归档。
- 命中 live tombstone → 不建候选；由用户显式 lift 后才允许再记。
- v1 不做向量去重；FTS5 + 小候选集 LLM 比较（**假设，待验证**）。
- 同一 `source_ref` 不重复写 evidence；重复跑抽取时先查 evidence。

### 4.5 冲突与取代

- 同 scope / subject / kind 下的矛盾（目标变了、偏好反转、结论被推翻）→ 新 `candidate` + `supersedes_id` 提议。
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
  from_event_id TEXT NOT NULL,
  to_event_id TEXT NOT NULL,
  trigger TEXT NOT NULL,                    -- session_end/manual/catch_up
  status TEXT NOT NULL DEFAULT 'running',   -- running/completed/failed/skipped
  candidates_created INTEGER NOT NULL DEFAULT 0,
  candidates_merged INTEGER NOT NULL DEFAULT 0,
  conflicts_proposed INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  cost_usd REAL,                            -- NULL = 未知
  error TEXT,                               -- 错误类型 / 摘要，不含内容
  skip_reason TEXT,                         -- no_new_events/invalid_output/...
  started_at TEXT NOT NULL,
  finished_at TEXT
)
```

- 启动补跑取每个 session 最近一条 `completed` 的 `to_event_id`，从下一条事件继续。
- `failed` 从同一 `from_event_id` 重试；`skipped` 不自动重试，除非用户手动。
- 手动重跑同一区间：靠 evidence `source_ref` 去重，不重复建记忆。
- run 表是投影 / 审计；事件日志是真相；DB 丢了可从事件日志重抽。
- `from_event_id` / `to_event_id` 不可改；失败重试用新 run。
- `cost_usd` 未知写 `NULL`，不写 0。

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

**v1 做**：session_end + manual + catch_up；四类记忆；procedure 从严；`user_stated` 指向 user 事件校验；candidate + evidence（`user_stated` normal 由 store 直接 active）；FTS5 去重；冲突提议；sensitivity；`memory_extract_runs`；成本记录；幂等。

**v1.x 延后**：逐轮抽取；向量去重 / 聚类；自动实体图谱；批量导入旧笔记；多语言；抽取质量 eval；自动敏感分级；抽取模型微调。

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
  source_ref：evt_101 / evt_102 / evt_103
  run：candidates_created=3, conflicts=0, status=completed

冲突：
  旧 active：目标岗位是后端 → 新 candidate：目标岗位是 AI 产品
  supersedes_id=旧；用户确认后旧 superseded，新 active。

敏感：
  「最近因为家里的事晚上睡不着」→ kind=event，sensitivity=sensitive；
  只本地；不进 eval；导出默认脱敏。
```

## 9. 变更记录

- 2026-11-25：memory-extract 对齐。决定：会话结束 + 手动 + 启动补跑；四类都抽、procedure 从严；只写 candidate + evidence；FTS5 去重 + 冲突提议；敏感内容入库但只本地 / 不进 eval / 导出脱敏；`memory_extract_runs` 做幂等与成本。
- 2026-12-01：M2-1 治理对齐。决定：`scope` 由调用方传入、不由模型输出；抽取前查 live tombstone，命中跳过；`fact`/`event` 保留自动转正，`preference`/`procedure` 只能用户确认；取代 / 拒绝写 tombstone；`authority` 由 origin 派生，extractor 不写用户授权。
- 2026-12-01（v0.3）：转正分层对齐。决定：`origin='user_stated'` 必须至少一个 `source_event_ids` 指向 role=user 事件；`user_stated` + normal + 非 supersede 由 store 直接 active；`inferred` preference/procedure 仍只由用户确认；sensitive / supersede / imported 留 candidate；extractor 不决定最终状态。
