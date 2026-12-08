# gateway / cli / web / infra（入口与部署）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.26（2026-12-05，M2-4 mastery 接线：schema v5、4 个 profile 模板、断点 / 关键点 / 题卷 / 证据 / K 状态机、`mastery.*` RPC 与 `marvis mastery` CLI；闭卷生成 + judge 待做）。v0.25（2026-12-05，M2-3b 旧注入块投影接线：`TurnRunner` 读会话日志旧块，指令带 `replacements`；插件用核心 `surfaceOp replace` 改请求表面。修正注入准备时机口径：在 `run()` 内、`budget.prepare` 后、`executeTurn` 前）。v0.24（2026-12-03，M2-3 记忆注入接线 + `@marvis/memory-inject`）。v0.22（2026-12-01，M2-1b 记忆 RPC + CLI 审核命令：`memory.*` 读 / 审核 / 取代 / pin / update；mutation 固定 `actor='user'`，敏感默认脱敏）。决定：本地优先、云就绪；v1 入口 CLI + Web；gateway 用 Hono 薄 BFF，不用开源网关产品当底座。改动纪律：schema / 状态机级改动在本文留痕。

## 1. 边界

**拥有**：
- gateway BFF：HTTP / JSON-RPC / SSE、会话索引、单用户鉴权、静态 Web、health / usage；
- CLI 客户端；Web SPA；
- Docker / Compose / Caddy / CI；本地优先部署与云迁移清单；
- 每日备份 / 恢复、请求日志、用量汇总。

**不拥有**：
- dsh agent 主循环、会话事件日志（dsh 是真相）；
- coach 状态（goals / dispatch / review / issue / mastery）；
- 记忆存储与提取；
- eval 的指标定义 / 回归集（`eval`）；
- 主动调度的触发 / 内容 / 窗口（`proactive`）；
- IM / 移动端 adapter（v1.x）。

**接口**：
- `POST /api/v1/rpc`：JSON-RPC 命令；
- `GET /api/v1/events?session_id=...`：SSE；
- `GET /api/v1/health` / `GET /api/v1/usage`；
- `POST /api/v1/auth/login` / `logout` / `GET /me`；
- JSON-RPC 方法：`session.list/resume/archive/history`、`chat.send/cancel`、`memory.*`、`mastery.*`；coach 方法按模块挂载；
- CLI 命令；Web 路由。

## 2. 形态与进程模型

```
CLI (TS) ─┐
Web (React)┴─ HTTP/JSON-RPC + SSE → Hono gateway → dsh agent + plugins
                                     ├─ auth
                                     ├─ session index
                                     ├─ SSE
                                     ├─ static web
                                     └─ health / usage
```

- **一个 Node 进程、一个端口**：gateway 与 dsh 同进程；Hono 提供 API、SSE、静态 Web；不另起 Nginx。
- CLI / Web 都是客户端；本地模式 = gateway 跑在 localhost，仍然走同一 API；单写者不变。
- 会话正文归 dsh 事件日志；gateway 只存会话索引（id / title / 更新时间），不复制正文。
- 流式用 SSE；命令用 JSON-RPC；health / auth / usage 用 REST；v1 不用 WebSocket。
- Web 由 Vite 构建为静态文件，Hono `serveStatic` 托管；SPA fallback 到 `index.html`。
- DB 通过 `SessionRepository` 隔离：M1 本地实现用 Node 24 内置 `node:sqlite`（零原生依赖，FTS5 可用），库文件 `data/marvis.db`；云上 Turso 仍走同一接口，M1 不实现。
- 不引入 Redis / 消息队列 / 微服务 / K8s；单用户负载不需要。

## 3. 接口

### 3.1 JSON-RPC

- 统一 `POST /api/v1/rpc`，envelope：`{jsonrpc:"2.0", id, method, params}`。
- 错误：`-32700 parse` / `-32600 invalid request` / `-32601 method not found` / `-32602 invalid params` / 应用错误 `4000 session_unavailable`、`4004 session_or_turn_not_found`、`4010 memory_unavailable`、`4014 memory_not_found`、`4090 session_busy`、`4091 client_msg_in_use`、`4092 memory_state`、`4093 memory_permission`、`4094 memory_rejected`。
- `params` M1 手写校验（方法少，避免新增依赖）；方法增多 / 类型共享时再迁 Zod，类型放 `packages/shared`。
- `chat.send` 带 `client_msg_id`；同一 id 重试不重复起 turn（幂等）。
- `chat.send` 参数含 `text` / `client_msg_id` / `session_id?` / `extra_budget?`；`extra_budget` 的语义与校验见 [`budget-guard.md`](budget-guard.md)，gateway 只做透传与硬上限校验。
- `chat.send` 返回 `{turn_id, session_id}`，正文走 SSE；不把长 turn 挂在单个 HTTP 请求上。
- v1 方法：`session.list` / `session.resume` / `session.archive` / `session.history`、`chat.send` / `chat.cancel`、`memory.*`、`mastery.*`；新会话由 `chat.send` 不带 `session_id` 时创建（不提前建空会话）。coach 方法（`plan.get` / `review.get` / `issue.list`）随模块上线挂载。
- 不做 `session.create`：空会话没有 dsh 日志，索引无法自洽；首次 `chat.send` 创建。
- 方法名稳定；破坏性改动走 `/api/v2`。

**M1-1a 已实现（2026-11-27）**

| 方法 | params | result | 说明 |
|---|---|---|---|
| `session.list` | `{status?: "active"\|"archived", limit?: 1..500}` | `{sessions: Session[]}` | 按 `last_event_at` 倒序；字段 snake_case |
| `session.archive` | `{session_id}` | `{archived: boolean}` | 幂等；只改投影状态 |
| `session.resume` | `{session_id}` | `{session_id, resumed: true}` | 校验索引；真正恢复在 `chat.send` |

**M1-1c 已实现（2026-11-27）**

| 方法 | params | result | 说明 |
|---|---|---|---|
| `chat.send` | `{text, client_msg_id?, session_id?, extra_budget?}` | `{turn_id, session_id, replayed?}` | 立即返回；turn 在后台跑，事件走 SSE |
| `chat.cancel` | `{turn_id}` | `{cancelled: boolean, reason?}` | 只表示「取消请求已受理」，不保证立刻停 |

- 幂等：相同 `client_msg_id` 返回同一个 `turn_id` / `session_id`，并带 `replayed: true`；若同时给了不同的 `session_id` → `4091 client_msg_in_use`。
- 同 session 已有 turn 在跑或排队 → `4090 session_busy`；不同 session 会排在全局 RunGate 后面（M1 仍全局串行）。
- `extra_budget` 超硬上限 → `-32602`，不静默截断。
- `chat.cancel`：未知 `turn_id` → `4004`；已结束 → `{cancelled: false, reason: "finished"}`；排队中 → 立即 settle 并返回终态（gate 槽位仍按全局串行释放）；运行中 → 写 cancel directive，由 budget-guard 轮询 / pre-step 执行（见 §3.2）。
- `chat.send` 不等待 turn 结束，因此参数以外的失败（provider / 预算 / 取消）只通过 SSE 的 `error` / `budget.exceeded` / `turn.end` 表达。
- HTTP 层：JSON-RPC 协议 / 应用错误仍返回 200；只有 JSON 解析失败返回 400 + `-32700`。
- 无 `SessionRepository` 时返回 `4000`；未知 session 返回 `4004`。

**M1-2 已实现（2026-11-29）**

| 方法 | params | result | 说明 |
|---|---|---|---|
| `session.history` | `{session_id, limit?: 1..200}` | `{session_id, messages: [{role, text, seq?, time?}], last_seq}` | 从 dsh JSONL 读最近消息，默认 50；未知 / 无日志 → `4004` |

- `session.history` 只读 dsh 日志，不经过 SSE ring；`last_seq` 供客户端在 `resync` 后去重。
- 只返回 `user/message` / `assistant/message` 的文本块；工具调用、reasoning、dsh 注入的非用户消息不进历史 RPC。用户消息要求 `source.kind` 缺失或为 `user`，因此 runtime-context（如 cwd 快照 / system reminder）以及其它非用户来源都会被过滤。
- 读取失败（非「日志不存在」）→ `4000`，不把磁盘错误伪装成空历史。

**M2-1b 已实现（2026-12-01）**

| 方法 | params | result | 说明 |
|---|---|---|---|
| `memory.list` | `{status?, kind?, sensitivity?, scope_type?, scope_id?, subject_type?, subject_id?, pinned?, limit?: 1..500, offset?, include_sensitive?}` | `{memories: Memory[]}` | 默认 `user:owner`；scope 两字段必须同时给 |
| `memory.get` | `{id, include_sensitive?}` | `{memory, evidence: Evidence[]}` | 未知 id → `4014`；敏感默认脱敏 |
| `memory.search` | `{query, ...filters, limit?: 1..100, include_sensitive?}` | `{results: [{memory, score}]}` | FTS5 trigram；短词走 LIKE |
| `memory.confirm` | `{id, reason?}` | `{memory, evidence}` | gateway 固定 `actor='user'`；replacement candidate 报 `4092`，走 `memory.supersede` |
| `memory.reject` | `{id, reason?}` | `{memory, evidence}` | archived + tombstone |
| `memory.archive` | `{id, reason?}` | `{memory, evidence}` | 清理，不写 tombstone |
| `memory.forget` | `{id, reason?}` | `{memory, evidence}` | archived + tombstone |
| `memory.supersede` | `{old_id, new_id, reason?}` | `{superseded, active}` | 固定 `actor='user'` + `confirmedByUser=true`；旧值 tombstone |
| `memory.pin` / `memory.unpin` | `{id, reason?, include_sensitive?}` | `{memory, evidence}` | 仅 active；pin 后 authority 升为 user；最多 20 条 |
| `memory.update` | `{id, content?, importance?, sensitivity?, subject_type?, subject_id?, reason?}` | `{memory, evidence}` | 至少一个 patch 字段；坏值 → `-32602` |

- 所有 `memory.*` mutation 的 actor 由 gateway 固定为 `user`，客户端不能通过参数提权；这与 CLI 的已认证用户语义一致。
- 读与 mutation 返回默认走 store 脱敏；`include_sensitive=true` 才返回敏感原文，审计快照不返回。
- 参数按方法白名单校验：未知 key / 坏枚举 / 坏 limit / search 的 `offset` 一律 `-32602`，不静默忽略。
- `memory.list` / `memory.search` 不传 scope 时只用 `user:owner`；project / agent scope 必须显式两个字段。
- 无 memory store → `4010`；参数错误 → `-32602`；store 状态 / 权限 / tombstone 错误分别映射 `4092` / `4093` / `4094`。

**M2-2 已实现（2026-12-02）**

| 方法 | params | result | 说明 |
|---|---|---|---|
| `memory.extract` | `{session_id, from_seq?, to_seq?, scope_type?, scope_id?}` | `ExtractRun` | 同步跑一次 `manual` 抽取并返回 run 记录；未知会话日志 → `4004`；未配置抽取模型 → `4010` |

- run 记录字段：`id / session_id / from_event_id / to_event_id / trigger / status / counts{candidates_created, candidates_merged, conflicts_proposed, skipped_count} / model / cost_usd / error / skip_reason / started_at / finished_at`。
- 抽取失败是 run 状态（`failed`），不是 RPC 错误：模型 / 数据库故障时 RPC 仍返回 200 + run 记录，CLI 以退出码 1 表示 `failed`。
- `session.archive` 在 active → archived 转换时后台触发 `session_end` 抽取，不阻塞 RPC 返回；重复 archive 不重复触发。
- 启动补跑在 gateway 监听后后台执行：默认最多抽 10 个会话，扫描最近 50 个；没有新事件的会话不建 run 行。

**M2-4 已实现（2026-12-05，切片 1–4）**

| 方法 | params | result | 说明 |
|---|---|---|---|
| `mastery.profile_list` | — | `Profile[]` | 4 个模板 + 用户 clone；模板只读 |
| `mastery.profile_clone` | `{template_id, new_id, name?}` | `Profile` | `new_id` 匹配 `[a-z0-9][a-z0-9._-]*`；重复 → `4095` |
| `mastery.profile_update` | `{id, patch}` | `Profile` | 模板不可改；版本 +1；只影响新断点 |
| `mastery.create_breakpoint` | `{goal_id, title, profile_id}` | `Breakpoint` | 创建时冻结 profile 定义；`goal_id` 只做非空校验 |
| `mastery.get` | `{id}` | `{breakpoint, key_points, questions, evidence}` | 未知 id → `4024` |
| `mastery.list` | `{goal_id?, status?}` | `Breakpoint[]` | `status` 非法 → `-32602` |
| `mastery.confirm_key_points` | `{breakpoint_id, key_points[]}` | `KeyPoint[]` | 3–7 个；确认后旧 active 归档、旧题卷失效 |
| `mastery.key_points` | `{breakpoint_id, include_archived?}` | `KeyPoint[]` | |
| `mastery.save_questions` | `{breakpoint_id, questions[]}` | `Question[]` | 5–10 题；覆盖全部关键点；K2 关键点至少 1 道 K2 题 |
| `mastery.questions` | `{breakpoint_id, include_inactive?}` | `Question[]` | |
| `mastery.attach_evidence` | `{breakpoint_id, evidence_type, source_refs[], ...}` | `{evidence, breakpoint}` | `closed_book`→K1/K2（需 coverage/judge/rubric/score），`artifact`→K3，`external`→K4（需反思 note） |
| `mastery.evidence` | `{breakpoint_id}` | `Evidence[]` | 只读 |
| `mastery.contest` | `{evidence_id, reason}` | `{evidence, breakpoint}` | 证据 `contested=1`，断点降为 `contested`，3 天内重检 |
| `mastery.due` | `{within_days?}` | `Breakpoint[]` | 默认 7；按 `next_check_at` 升序 |
| `mastery.summary` | `{goal_id}` | `{total, by_status, by_stage, due_now, breakpoints[]}` | 只读聚合 |
| `mastery.propose_key_points` | `{breakpoint_id, source, source_ref}` | `{key_points[]}` | 模型从材料抽 3–7 个候选；只返回、不落库 |
| `mastery.generate_questions` | `{breakpoint_id}` | `{questions[]}` | 模型生成 5–10 道候选题；覆盖关键点；只返回、不落库 |
| `mastery.check` | `{breakpoint_id, answers[], closed_book, source_refs[]?, session_id?}` | `{evidence, breakpoint, judge}` | 独立 judge 判卷，代码重算 coverage / stage / passed；写 closed_book evidence |

- 无 mastery store 或模型未配置 → `4020`；未知断点 / evidence / profile → `4024`；参数 / 状态机错误 → `-32602` / `4095`；模型输出非法 → `4020`。
- 闭卷证据的 `passed=true` 在 store 内硬校验：coverage 覆盖全部 active 关键点、core 全过、score ≥0.8、`judge_model` / `rubric_version` 必填；失败证据允许留痕。
- `mastery.check` 必须显式 `closed_book=true`、答案不能为空且覆盖全部 active 题，并给 `source_refs` 或 `session_id`；judge 自报的 `passed` / `score` 不采用。
- 题卷的 `target_stage` 不得高于其关键点（`save_questions` 与生成校验同时强制）。
- CLI：`marvis mastery profiles|clone|create|show|keypoints|questions|attach|propose|gen-questions|check|due|summary|contest`；文件输入用 `--file`；`keypoints` / `questions` 也接受 `propose --json` / `gen-questions --json` 的包装对象。

### 3.2 SSE

- `GET /api/v1/events?session_id=...`；Web 用 Cookie，CLI 用 Bearer + `fetch` 流（`EventSource` 不能自定义 header）。
- 连接后先发 `ready {session_id, mode: "live" | "replay" | "resync", active_turn_id}`；`active_turn_id` 是本进程内该 session 仍在排队 / 运行的 turn（无则 `null`），客户端据此恢复运行态与取消入口。此后该 session 的 turn 事件广播给所有订阅者。
- 事件（derived，不是 dsh 原始 notification）：

| event | data | 触发 |
|---|---|---|
| `turn.start` | `{turn_id, session_id, turn}` | dsh `turn/start` |
| `step.start` / `step.end` | `{turn_id, step}` | dsh `step/start` / `step/end` |
| `message.done` | `{turn_id, step, text, message}` | dsh `assistant/message`；按 step 到达 |
| `tool.call` | `{turn_id, step, call_id, name, arguments}` | dsh `tool/call` |
| `tool.result` | `{turn_id, step, call_id, is_error, content}` | dsh `tool/result` |
| `session.title` | `{turn_id, title}` | dsh `session/title` |
| `turn.end` | `{turn_id, session_id, status, finish_reason?, budget?}` | gateway 在 turn 收尾时发一次；`status = ok / cancelled / budget / error` |
| `budget.warning` / `budget.exceeded` | `{turn_id, ...}`，字段见 [`budget-guard.md`](budget-guard.md) §4 | gateway |
| `error` | `{code, message, turn_id?}` | budget prepare 失败 / harness 失败 |
| `resync` | `{session_id, reason: "history_gap"}` | `Last-Event-ID` 已不在内存 ring |
| `heartbeat` | `{time}` | 15s，无 `id`，不更新 `Last-Event-ID` |

- `id = d:<session_id>:<seq>` 或 `g:<session_id>:<boot>:<n>`；`d` 用 dsh `seq`，`g` 的 `boot` 是 gateway 进程启动标识（跨重启不复用），`n` 是进程内计数。
- 每个 session 保留最近 500 帧的内存 ring；`Last-Event-ID` 命中则从下一帧重放，未命中发 `resync` 后只发新帧。gateway 重启 / ring 淘汰都会触发 `resync`，客户端用 `session.history` 重取历史。
- **没有 token 级 delta**：dsh SDK 只向宿主转发已提交的 session event（`assistant/message` 在 step 结束时才有完整内容），v1 不做假流式；CLI/Web 按 step 渲染。
- 一个客户端一个 SSE；同会话多客户端广播；连接断开不取消 turn（turn 由 gateway 托管）。要停止必须显式 `chat.cancel`。
- 已知 session 应先连 SSE 再 `chat.send`；新 session 在 send 前没有 id，客户端可先 send 再以 `replay=all` 连接，ring 会重放已发生的帧，避免极快 turn 的终帧丢失。`Last-Event-ID` 优先于 `replay=all`。
- 心跳 15s；`retry: 3000`；代理关 buffering（Caddy `flush_interval -1`），响应头 `X-Accel-Buffering: no`。
- 事件只带当轮内容 / 摘要；SSE 不复制全量历史；ring 只服务断线重连，不是第二个事件日志。
- **取消是 best-effort**：运行中的 turn 由 gateway 写 cancel directive，budget-guard 轮询 / 下一个 `agent/pre-step` 执行；机制、延迟与边界以 [`budget-guard.md`](budget-guard.md) §4 为准。dsh SDK 没有 cancel RPC，这是现有版本能做到的最短路径；最多多跑一个 step 的模型调用。

### 3.3 REST / 静态

- `GET /api/v1/health`：`{ok, service, version, db}`；不泄露内部路径 / 密钥。
- `GET /api/v1/usage?days=N`：每日请求数 / tokens / `cost_usd`（恒 NULL）；需鉴权，口径见 §8。
- `POST /api/v1/auth/login` / `logout`；`GET /api/v1/auth/me`。
- `GET /` 静态 Web：`apps/web/dist` 存在时自动托管（`MARVIS_WEB_DIST` 可覆盖；未构建则只提供 API）；`index.html` 在 gateway 启动时读入，重新构建后需重启 gateway；`/assets/*` 内容哈希长缓存，`index.html` / SPA fallback `no-cache`；未知无扩展名路径 fallback `index.html`，带扩展名或 `/api/*` 返回 404。

### 3.4 gateway 在一轮请求里的作用

所有客户端走 `chat.send` + `/api/v1/events`；M0 的 `/api/v1/chat` / `/chat/stream` 已删除。

**职责边界**

| 组件 | 拥有 | 不拥有 |
|---|---|---|
| gateway | turn 宿主、幂等窗口、RunGate、日账本、directive、结果映射 | 模型循环、预算拦截、会话正文 |
| dsh | agent loop、事件日志、工具执行 | 跨 session 预算、HTTP |
| budget-guard | loop 内检查与停止 | 日账本、预警传输 |
| CLI / Web | 展示、重连 | 共享状态写入 |

gateway 存在的理由：CLI 可断可多开，但 turn 只能有一个宿主；账本与幂等要求单写者。

**一轮时序**

```text
CLI/Web                    gateway                              dsh / budget-guard
 │ GET /events?session_id     │                                      │
 ├───────────────────────────>│ subscribe (ready)                    │
 │ POST /rpc chat.send        │                                      │
 ├───────────────────────────>│ 1 validate + client_msg_id idempotency
 │                            │ 2 session busy? ──yes──> 4090        │
 │                            │ 3 harness.session(id): resume-first  │
 │                            │ 4 gate.enter: mark busy, queue       │
 │                            │ 5 turns.start → return turn_id       │
 │<── {turn_id, session_id} ──┤                                      │
 │                            │ 6 await lock → budget.prepare        │
 │                            │      scan logs + pending             │
 │                            │      write directive ───────────────>│ turn/start: read once
 │                            │ 6.5 memory.inject → write directive ─>│ first pre-step: prepend block
 │                            │ 7 session.run ──────────────────────>│ loop: pre-step check
 │<── SSE turn.start/step/... ─┤<──────── session events ─────────────┤ stop → turn/end hook:budget:*
 │                            │ 8 record(events) → pending           │
 │<── SSE turn.end ────────────┤    settle, clear, release            │
 │ POST /rpc chat.cancel       │                                      │
 ├───────────────────────────>│ write cancel directive (best effort) ─>│ poll / next pre-step
```

**RunGate**

```text
A: [lock]──run──────────[release]
B:        queue─────────[lock]──run──[release]
same session, second request → 409 session_busy（不排队）
```

日账本不是实时预留；并发 run 会基于同一快照判断 → 合计超支。当前全局串行，吞吐 1；预算预留后放开。

**TurnRegistry**

`Map<clientMsgId, Entry>`；Entry = `{sessionId, outcome: Promise, settledAt}`。

| 情况 | 行为 |
|---|---|
| 首个 id | `begin()` 建 owner，执行 run |
| 同 id 重试（进行中 / 已结束） | 返回同一个 `{turn_id, session_id, replayed: true}`，不 run / 不记账 |
| 同 id 换 sessionId | RPC `4091 client_msg_in_use` |
| 无 clientMsgId | 不去重 |
| gateway 重启 | 窗口丢失，同 id 当新 turn |

- settle 只生效一次；`finally` 兜底，防 promise 悬挂；结束后保留 5 分钟，`get` / `begin` 时清理。
- 收到 `replayed: true` 的客户端用 `replay=all` 连接 `/events`，补已发生的帧；gateway 不在 HTTP 响应里重放中间事件。
- CLI 对 `chat.send` 的传输失败 / 5xx 用同 `client_msg_id` 重试一次；无法区分重启，属已知限制。

**预算 / provider / workspace**

- 预算：gateway 算账 + 写 directive + 映射停止；插件 loop 内执行。字段与时序见 [`budget-guard.md`](budget-guard.md) §4 / §5。
- 记忆注入：`TurnRunner` 在 `run()` 内、`budget.prepare` 之后、`executeTurn` 之前调 `MemoryInjectService`（检索 / 阈值 / 排序 / 预算，见 [`memory-inject.md`](memory-inject.md)），把结果写成 `<dshHome>/memory/inject-directives/<session>.json`；`@marvis/memory-inject` 在**本轮第一步** `agent/pre-step` 读一次，先按 `replacements` 用核心 `surfaceOp replace` 重写旧块，再把新块作为 `source.kind='memory-inject'` 的 UserMessage 插到用户消息前，并写侧车 trace `<dshHome>/memory/inject-traces/<session>.jsonl`（dsh 插件记录是实验 API 且跨模块实例 brand 检查失败，详见 memory-inject.md §7）。空块也写指令（覆盖上一轮），回合结束兜底删除；注入失败只记日志，不失败回合。
- 预算停止优先：`budget:*` + attempt 失败 → 429，失败进 `detail`。
- provider：默认 `opencode-go`（pi-ai / OpenAI-compatible）→ `deepseek-v4.1-flash`；`MARVIS_PROVIDER` / `MARVIS_MODEL` 可覆盖。
- 启动：读仓库根 `.env`；`MARVIS_WORKSPACE` 默认仓库根。
- dsh 冷启动：本机实测 21.8–28.0s（`--dump-config` 6.5s），SDK `initializeTimeoutMs` 默认 10s 会误判超时；gateway 默认 60s，`MARVIS_DSH_INIT_TIMEOUT_MS` 可覆盖。
- 证据：[`M0-RETRO.md`](../M0-RETRO.md)；工具权限：[`tools.md`](tools.md)。

## 4. 认证与安全

- **模式**：`AUTH_MODE=local`（只绑 loopback，无登录）| `password`（远程 / 云）。
- 安全阀：`local` 模式检测到非 loopback `HOST` → 拒绝启动，防误暴露。
- 密码：Node 内置 `scrypt`（N=16384, r=8, p=1）；只存 `AUTH_PASSWORD_HASH`；不存明文。生成：`pnpm auth:hash` 从 stdin 读取，输出 `scrypt$...`。
- Web：`POST /api/v1/auth/login` 成功发 JWT（HS256，`aud=web`，默认 30 天），`HttpOnly; SameSite=Strict; Secure`；`/auth/logout` 清 Cookie；轮换 `AUTH_SECRET` 即全端失效。
- CLI：登录时 `client="cli"` 取 JWT（`aud=cli`），由 CLI 存 `~/.config/marvis/config.json`（0600）；请求用 `Authorization: Bearer`。
- CSRF：Cookie 认证的写请求要求 `X-Marvis-CSRF: 1` + SameSite；CLI Bearer 不需要。`/auth/logout` 为公开端点（只清 Cookie），不要求 CSRF。
- CORS：生产同源；开发用 Vite proxy；不开 `*`。
- 限流：登录 5 次/分/IP；`password` 模式下 RPC 120 次/分/audience+IP；内存计数，429；不引入 Redis。
- 请求体上限 1MB；POST 只收 `application/json`（`/auth/logout` 除外，其它 → 415），浏览器跨源表单 / `text/plain` 因此进不来；SSE 不收 body。
- 本地模式的浏览器请求若带 `Origin`，只允许 loopback（`localhost` / `127.0.0.1` / `[::1]`），否则 403；CLI / curl 无 `Origin` 不受影响。
- 响应头：`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`；CSP / HSTS 等 Web / 云上线时补。
- 日志脱敏：`authorization` / `cookie` / `password` / `token` 不入日志；不记录会话正文。
- L3：外部动作（发消息 / 发邮件 / 开放接口写）仍先问；gateway 只传递审批，不自动执行。
- 远程访问：优先 Tailscale / Caddy 内网；不直接暴露公网；云上只开 443。
- 依赖：锁文件 + `pnpm audit`；不引入来源不明的网关插件。

## 5. 会话与数据模型（2 张投影表）

```sql
gateway_sessions (
  id TEXT PRIMARY KEY,                    -- 对外 session id
  dsh_session_id TEXT NOT NULL UNIQUE,    -- dsh 事件日志 id
  title TEXT,
  status TEXT NOT NULL DEFAULT 'active',  -- active/archived
  last_event_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

usage_daily (
  day TEXT PRIMARY KEY,                   -- YYYY-MM-DD（本地时区）
  requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,                          -- NULL = 未知，不写 0
  updated_at TEXT NOT NULL
)
```

**M1 实现（2026-11-27）**

- `SqliteSessionRepository`：`node:sqlite`，WAL + `busy_timeout`；schema 版本用 `PRAGMA user_version`。
- 启动：扫描 `DSH_HOME/sessions/*/*/session.v4.jsonl`，从 `session` / `session/title` / `user/message` / 事件时间重建索引；标题回退只用用户撰写（`source.kind` 缺失或 `user`）的首条消息，跳过 runtime-context 注入。
- turn 后：从 `RunResult.events` 更新 `title` / `last_event_at`；回复前写入，失败只记日志，不影响 turn。
- M1 暂以 `dsh_session_id` 作为 `id`；保留双列，以后换 gateway 自造 id 时不改客户端。
- 解析失败的文件跳过；本轮存在跳过时不做 missing 归档，避免临时读失败误归档。

| 时机 | 动作 |
|---|---|
| 启动 | 全量扫描 → upsert；日志缺失 → `archived` |
| turn 后 | 从事件更新标题 / 最后事件时间 |
| 手动归档 | 只改 `status`，不删 dsh 日志 |

约束：
- 两张都是**投影**，dsh 事件日志是真相；可从日志重建。
- `gateway_sessions` 只存标题 / 归档状态等用户元数据；不复制正文；dsh 日志缺失 → `archived`。
- `usage_daily` 按日从 dsh usage 事件重算（先删后写），不做增量累计假设；未知成本写 `NULL`。
- 会话删除 = `archived`，不物理删 dsh 日志；物理清理走单独导出 / 清理命令。
- 认证不建表：JWT + 环境变量；单用户不需要用户表 / 角色表。
- `gateway_sessions` 加 `(status, last_event_at)` 索引；`usage_daily` 按 `day` 查询。
- 不存 SSE 历史；`/api/v1/events` 只用进程内 500 帧 ring 服务短断线，完整历史仍在 dsh 日志。

**M1-1c 实现（2026-11-27）**

| 文件 | 职责 |
|---|---|
| `event-bus.ts` | 每 session 500 帧 ring、订阅广播、`Last-Event-ID` 重放 / `resync` |
| `turn-runner.ts` | 后台 turn、`turn_id`、事件映射、`chat.cancel`、cancel directive 写 / 清 |
| `turn-registry.ts` | 幂等窗口扩展为 `turn_id` 索引；记录 `cancelRequested` / settled |
| `rpc.ts` | `chat.send` / `chat.cancel` 参数校验与错误映射 |
| `app.ts` | `GET /api/v1/events`；把 `/rpc` 接到 turn runner |

- turn 在 `chat.send` 返回后异步跑：`gate.enter` → 清旧 cancel → `budget.prepare(turn_id)` → `session.run` → 索引 / 记账 → 发 `turn.end` → 清 directive / 释放 gate。
- turn 状态只存内存：gateway 重启后无法 `chat.cancel` 旧 turn；dsh 日志仍可 resume。
- 错误分两段：参数 / 忙 / 未知 session 在 RPC 同步返回；provider / 预算 / 取消在 SSE 异步返回。
- `turn.end` 由 gateway 统一发一次，dsh 原始 `turn/end` 不直接透传；`status` 映射见 §3.2。

**M1-5 实现（2026-11-30）**

- `usage_daily` 由 `usage.ts` 的 `scanUsageDays` 从 dsh 日志按本地日重算；仓储 `replaceUsageDaily` 在事务内先删后写，`listUsageDaily(fromDay)` 读取。
- `requests` 计带 usage 的 `assistant/message` / `assistant/attempt` / `compaction/summary`；`input_tokens = inputTokens + cacheReadTokens + cacheWriteTokens`，与预算账本 `billedTokens` 口径一致。
- `cost_usd` 恒 `NULL`；价格源确定前不写 0，也不估。

## 6. CLI / Web

### 6.1 CLI

- 薄客户端：不内嵌 coach / 记忆 / 调度逻辑；全部走 gateway。
- 已实现（M1-2）：`login` / `logout` / `config` / `chat` / `sessions` / `history` / `cancel` / `health` / `replay`；M2-1b 加 `memory list/search/show/confirm/reject/archive/forget/supersede/pin/unpin/update`（`memory list` 默认 `status=candidate`），M2-2 加 `memory extract`；`today` / `dump` / `review` 随对应模块落地，不在 CLI 里先造假数据。
- 本地模式：默认 `http://127.0.0.1:8787`；URL 优先级 `--url` > `MARVIS_GATEWAY_URL` > config > 默认。
- Token：`~/.config/marvis/config.json`（`MARVIS_CONFIG` / `--config` 可覆盖，`XDG_CONFIG_HOME` 可改根目录；POSIX 0600，Windows 继承 ACL）。token 只发给保存它的 URL，换 gateway 不带旧 token；不打印、不进 shell history。
- 登录：`login` 先 `GET /auth/me` 判本地 / 密码模式；密码模式优先 `MARVIS_PASSWORD`，否则 TTY 隐藏输入。非 loopback 的 `http://` 会在发密码前警告明文传输（本地模式 / 局域网可用，远程应使用 HTTPS）。`logout` 只清本地 token（JWT 无状态，轮换 `AUTH_SECRET` 才全局失效）。
- `chat`：已知 session 先连 SSE 再 `chat.send`；新 session 先 send 再 `replay=all` 连接；send 传输失败同 `client_msg_id` 重试一次；事件流 15s 内未收到 `ready` 视为连接失败；断线用 `Last-Event-ID` 重连（最多 3 次），`resync` 后调 `session.history` 补最近消息，并用 `last_seq` 跳过之后重放的重复消息。assistant 文本走 stdout，session / turn / 工具 / 预算警告走 stderr。
- Ctrl-C 只停本地渲染，打印 `marvis cancel <turn_id>`；不自动杀 turn。退出码 0 / 1 / 2 / 3 / 130（ok / error / usage / budget / interrupted）。
- 输出：纯文本；`sessions` / `history` / `config` 支持 `--json`；不搞 TUI 重框架。

### 6.2 Web

- React + Vite + TS SPA；`apps/web`；构建产物 `apps/web/dist` 由 gateway 托管。开发时 Vite 5173 把 `/api` proxy 到 gateway 8787。
- 已实现（M1-3）：密码 / 本地模式登录（同源 HttpOnly Cookie）、会话列表、历史加载、新会话 / 续聊、SSE 渲染、取消、断线重连与 `resync` 补历史。
- 状态：纯 React state + fetch / `EventSource`（`api.ts` 管传输、`chat-state.ts` 管纯状态）；暂不引 React Query / Redux。共享类型与 JSON-RPC 解析在 `packages/shared`；SSE 生命周期在 `hooks/useSessionEvents.ts`，会话 / 发送 / 取消状态在 `hooks/useChatSession.ts`，`App.tsx` 只组合 auth 与布局。
- 测试：`jsdom` + Testing Library（dev-only）覆盖登录 / 密码模式退出 / 会话切换 / 发送 / 取消 / hash 恢复 / `resync`；`App.test.tsx` 用 fake `EventSource` 推 SSE 帧，不依赖真实浏览器。真实浏览器交互仍 **NOT RUN**。
- 去重：历史用 `session.history` 的 `last_seq`，实时帧用 dsh seq（`d:<session>:<seq>`）；`resync` 重拉历史时按 seq 合并 fetch 期间到达的实时消息，并保留尚未入库的本地消息，不只按文本去重。
- 会话恢复：选中会话写入 `#session=<id>`，刷新 / 重新登录后自动打开；新建对话清空 hash。取消失败回到运行态并提示，`finished` / `4004` 清运行态。
- 登录：`POST /api/v1/auth/login` 带 `client="web"` 换 Cookie；Cookie 写操作带 `x-marvis-csrf: 1`；local 模式跳过登录。密码模式走 HTTP 调试需 `AUTH_COOKIE_SECURE=false`；非 loopback 的 HTTP 登录页会显示明文传输警告，远程必须 HTTPS。
- 页面：当前登录 + 聊天；今日计划 / 晚三对照 / 周检入口随 proactive / coach 模块接入，不在 Web 里先造假数据。
- PWA：M1.5 加 manifest + service worker；Web Push v1.x。
- 不在 Web 里做业务规则；按钮只是调用 gateway 方法。

## 7. 部署：本地优先，云就绪

### 7.1 本地（v1 主）

- 开发：`pnpm dev`（gateway + Vite，Web 5173 proxy `/api` → 8787）；`AUTH_MODE=local`；SQLite `data/marvis.db`；dsh 日志 `data/dsh/sessions/`。本地验证形态：`pnpm build` 后由 gateway 在 8787 同端口托管 `apps/web/dist`（gateway 仍以 tsx 运行）；生产容器 / Docker 见 M1-4。
- 生产：`docker compose up -d --build`；`app` 容器；数据卷 `E:\marvis-data:/data`（Windows），workspace 卷 `E:\marvis-workspace:/workspace`；端口只发布到 `127.0.0.1:8787`。容器内 `HOST=0.0.0.0`，但 `AUTH_MODE=password`（`AUTH_SECRET` / `AUTH_PASSWORD_HASH` 由 `.env` 经 `env_file` 注入），不新增 local 豁免。`AUTH_COOKIE_SECURE=false` 只用于本地 HTTP。
- 容器 profile：镜像内 `/opt/dsh-profile` 是 `sdk-minimal` 模板；entrypoint 在 `/data/dsh/profiles/sdk-minimal` 不存在时播种 `package.json` / `pnpm-workspace.yaml` / `cordis.yml` / `cordis.patch.yml`，并把 `node_modules` 软链到 `/opt/dsh-profile/node_modules`（不整目录复制，升级镜像时依赖自动跟随）。已有 profile 不覆盖，避免升级时丢用户配置；代价是旧卷升级后不会自动获得新插件（如 `@marvis/memory-inject`）。升级含新插件的镜像时，先备份再删除 / 重命名 `/data/dsh/profiles/sdk-minimal`（下次启动重新播种），或手动把镜像 `package.json` 里的 `@marvis/*` 依赖与 `cordis.patch.yml` 合并进卷内 profile；未做自动迁移（v1 已知限制）。
- 访问：`http://127.0.0.1:8787`；手机 / 另一台机器用 Tailscale；不映射公网端口。
- 备份：gateway 启动 + 每小时检查；当天 `daily-YYYY-MM-DD.tar.gz` 已存在则跳过（重启幂等）。内容：`VACUUM INTO` SQLite 快照 + `dsh/sessions` + `dsh/marvis` + profile 配置 allowlist + `manifest.json`；不复制 `.credentials.yaml` / `.env*` / `*.key` / `*.pem` / `node_modules`。输出到数据目录的 `backups/`（开发 `data/backups/`，Docker `E:\marvis-data\backups`）；保留最近 7 个 daily + 最近 4 个 ISO 周各最早一个；失败记日志、每小时 tick 重试，连续 2 次失败 `/health` 标 `backup:"degraded"`（顶层 `ok` 仍只反映 DB）。「日」按进程时区（容器由 compose 注入 `TZ`）。
- 恢复：`pnpm restore <backup.tar.gz> --yes`（先停 gateway；健康端点有任何 HTTP 响应时拒绝执行，`--force` 跳过探测）；db 存在时先做 `pre-restore-*` 备份（不触发保留清理），再把 DB / sessions / marvis / profile 配置换成归档内容；旧数据留 `.pre-restore-<ts>` 副本。备份含个人信息，放本地 E 盘 / 加密盘；每季度演练一次。

### 7.2 云（M1.5+，可选）

- 同一镜像上 Lightsail；Caddy 自动 TLS + 域名（或 Tailscale）。
- DB：Turso，或 SQLite 持久卷；从本地导出 / 导入；`DATABASE_URL` 切换。
- `AUTH_MODE=password`；`AUTH_SECRET` / `AUTH_PASSWORD_HASH` 用环境变量 / Docker secret；CLI 重新 `login`。
- 备份：每日打包回本机 `E:\marvis-data\backups`；云盘 / S3 可选；恢复演练后再切主。
- 迁移清单：导出本地 DB + sessions → 导入云 → 设 env → DNS / TLS → 登录 → 健康检查 → 备份 → 回滚镜像。
- 云不是前置：本地跑通再上；上云不重写代码，只换配置。

### 7.3 配置

| env | 说明 |
|---|---|
| `HOST` / `PORT` | 默认 `127.0.0.1:8787`；远程才 `0.0.0.0` |
| `MARVIS_DATA_DIR` | 数据目录；容器内 `/data`，本机 `E:\marvis-data` |
| `MARVIS_DB_PATH` | 覆盖 SQLite 文件路径；测试 / 特殊部署用 |
| `AUTH_MODE` | `local` / `password` |
| `AUTH_SECRET` | JWT 签名密钥，32+ 字节；`password` 必填 |
| `AUTH_PASSWORD_HASH` | scrypt 哈希；`pnpm auth:hash` 生成；不存明文；写进 compose 的 `env_file` 时必须用单引号包住，否则 `$salt` / `$hash` 会被插值成空串 |
| `AUTH_TOKEN_TTL_SECONDS` | JWT 有效期，默认 30 天 |
| `AUTH_COOKIE_SECURE` | 默认 `true`；本地 HTTP 调试设 `false` |
| `AUTH_COOKIE_NAME` | 默认 `marvis_session` |
| `DATABASE_URL` | SQLite 文件或 Turso URL |
| `DATABASE_AUTH_TOKEN` | Turso token；本地空 |
| `PUBLIC_BASE_URL` | 远程 Web / Cookie / 链接用 |
| `LOG_LEVEL` | pino level |
| `TZ` | 进程时区；compose 默认 `Asia/Shanghai`，决定 `usage_daily` 的「日」边界 |
| `MARVIS_DATA_HOST` / `MARVIS_WORKSPACE_HOST` | 仅 compose：宿主机绑定路径，默认 `E:/marvis-data` / `E:/marvis-workspace` |
| `MODEL_PROVIDER_*` | dsh 模型配置；不进代码 |

## 8. 观测、备份、故障

- 日志：pino JSON 到 stdout（`LOG_LEVEL`，默认 info；测试默认 silent）；每个请求一行：`request_id`、method、path（不含 query）、status、duration_ms，鉴权后附 `auth_mode` / `auth_aud` / `auth_via`；响应回写 `x-request-id`。不记正文 / header / 密钥；pino redact 覆盖根级与四层嵌套内的 password / token / authorization / cookie / `AUTH_SECRET` / `AUTH_PASSWORD_HASH`；`err` 走白名单序列化（type / message / stack / code / cause），HTTP 客户端错误的 `config` / `request` 不落日志。
- 错误：结构化错误码 + request_id；未捕获异常由 `onError` 记 stack 到日志，客户端只收 `{error:"internal_error", request_id}`。
- 健康：`/api/v1/health` 只返回 ok / 版本 / DB；备份连续 2 次失败附 `backup:"degraded"`；dsh 主动探测延后。
- 用量：`GET /api/v1/usage?days=N`（1–90，默认 7，需鉴权）每次从 dsh 事件日志重算窗口内 `usage_daily`（先删后写，异步读取，不阻塞 SSE），返回每日 `requests / input_tokens / output_tokens / cost_usd` 与 totals；`requests` = 带 usage 的计费事件数；`input_tokens + output_tokens` = 预算账本 `billedTokens`（`totalTokens` 优先，cache read / write 归入 input）；`cost_usd` 恒 `NULL`（无可信价格源，不估）。「日」按进程时区切分：本地开发用系统时区，容器由 compose 注入 `TZ`（默认 `Asia/Shanghai`）。
- 故障：
  - dsh 崩溃：gateway 捕获，SSE 发 `error` 并关闭；日志在，重启恢复；客户端重连。
  - SSE 断：心跳 + `Last-Event-ID` 重放；缺口 `resync`。
  - SQLite 锁：WAL + `busy_timeout`；单写者；长事务拆小。
  - 备份失败：日志 + 每小时 tick 重试；连续 2 次失败 `/health` 标 `backup:"degraded"`（不判死进程）。
  - 密钥轮换：`AUTH_SECRET` 换 → 所有 JWT 失效；CLI 重新登录。
- 不引入 Prometheus / Grafana / Sentry v1；OTel / Langfuse 只在 M4 评估旁路。

## 9. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `dsh` | 主循环 / 会话日志 / 工具 / 模型适配；gateway 调 SDK，不复制日志 |
| `coach-*` | gateway 挂载其 JSON-RPC 方法；不写 coach 状态 |
| `mastery` / `memory-*` | 通过方法调用；gateway 不存业务数据 |
| `proactive` | 读 `push_log` / inbox；SSE 推 `push` 事件；不写调度 |
| `eval` | 读 usage / trace_ref；gateway 不做 eval 判定 |
| `profile-serve` | 本文件 §10；v1.x 只读开放，gateway 承载 stdio bridge 与只读路由 |
| `infra` | 本模块的一部分；Docker / CI / Caddy / 备份 |

## 10. profile-serve（v1.x 只读开放）

**边界**：对外只读接口，把个人画像、目标上下文、非敏感记忆、掌握度摘要暴露给其它 Agent；不写任何状态。schema 归 `memory-store` / `mastery` / `coach-*`，本模块只做读取与授权。

**传输**：v1.x 先本地 stdio MCP——CLI `marvis mcp` 作为 bridge，内部经 localhost 调 gateway；HTTP 只读后补。消费方：Claude Code / Codex 等本机 Agent。

**已定决策（2026-11-25）**：

- `sensitive` 一律不返回（本地 Agent 的模型仍是第三方）；
- 独立 scope token（`profile:read` / `memory:read` / `mastery:read`），本地也验，可撤销；不借 UI 登录态；
- 先 4 个只读 tool：`get_profile` / `get_goal_context` / `search_memories` / `get_mastery`；不加写工具；
- 每次调用写 `profile/serve_call` 事件：caller / tool / scope / result_count / latency_ms / result；不记 query 正文与返回内容。

**不暴露**：原始会话日志 / 完整对话、证据全文、`sensitive` 记忆、密钥 / token、eval 明细。

**延后到 M1.5 前再定**：MCP SDK / transport、`profile_tokens` DDL、tool JSON schema / 分页 / token 上限、HTTP REST、审计保留期、远程 token 轮换。

## 11. v1 范围 / 延后 / 待验证

**v1 做**：Hono BFF；CLI；Web；本地 Docker；`AUTH_MODE=local|password`；SSE + JSON-RPC；2 张投影表；health / usage；备份 / 恢复；CI；Vitest。

**节奏**：M0 骨架（Hono + SSE echo + CLI）；M1 完整（会话 / Web / auth / Docker / CI）；M1.5 上云（可选）。

**v1.x 延后**：PWA Web Push；IM / 移动端 adapter；多用户 / OAuth / RBAC；MCP / profile-serve；Langfuse / OTel；Prometheus / Grafana；Redis / 队列；WebSocket；原生 App；多实例。

**待验证（假设）**：
- 单进程 gateway + dsh 是否稳定；dsh 崩溃是否会拖垮 gateway；
- SQLite 单用户负载是否够；Turso 延迟是否可接受；
- 本地优先 + Tailscale 是否满足「随时可用」；
- 30 天 JWT 是否合适；
- SSE 在 Caddy / 手机网络下的重连体验；
- React/Vite 是否是最省力的 Web 方案；
- 单用户密码 + Cookie 是否足够，不引入 OAuth；
- M1.5 上云的真实成本 / 运维时间。

## 12. 变更记录

- 2026-12-05：v0.29，真实模型 E2E 发现 OpenCode go 端点缺少 `x-opencode-session` 时返回 `400 MissingSessionID`，共享 `chat-model` 改为每次请求发送 UUID。修复后 provider 探测变为 `429 GoUsageLimitError`（账号月度配额耗尽，约 10 天 2 小时后重置），真实模型 E2E 仍 `BLOCKED`。真实 gateway + CLI 链路改用本地 fake provider 走通 create → propose → keypoints → gen-questions → questions → check → due → summary，断点 K0 → K2。验证：`verify:full` PASS，60 files / 605 tests。
- 2026-12-05：v0.28，M2-4 切片 4 review 修复：`mastery.check` 拒绝空白答案；`generate_questions` 的可用题型按 profile 动态给出；CLI `keypoints` / `questions` 接受 `propose --json` / `gen-questions --json` 的包装对象；artifact / external 首次 `mastered` 写 `last_checked_at` 锚点（`mastery-state`）。共享 `chat-model` 的错误类名统一为 `ChatModel*`，extract 通过别名保持 `instanceof`，请求错误文案由 label 保持。验证：typecheck、lint、60 files / 605 tests、`verify:full` PASS。真实模型 E2E `NOT RUN`。
- 2026-12-08：v0.28，记忆注入追踪改侧车 JSONL：会话级 E2E 发现 `appendPluginRecord` 在真实 dsh 会话必抛 `Receiver must be an instance of class Session`（dsh 实验 API 限制 + 链接插件与 profile 的 `@deepseek-ai/dsh-session` 不是同一模块实例）。`@marvis/memory-inject` 改为写 `<dshHome>/memory/inject-traces/<session>.jsonl`（`kind=inject|replace`，不含正文），绑定 profile 的 `directivesDir` 兄弟目录；gateway 侧无改动，旧块投影仍从会话日志的注入消息重放。验证：`pnpm e2e:memory` PASS（manual 抽取 / 注入送达 / 旧块替换 / session_end 抽取）。
- 2026-12-05：v0.27，M2-4 切片 4：新增 `mastery.propose_key_points` / `generate_questions` / `check` 三个模型方法；`MasteryCheckService` 用独立 generator / judge 调用，判卷结果由代码按 rubric 与 coverage 规则重算；`save_questions` 强制题目阶段不高于关键点。共享 `chat-model` 适配层（extract 行为不变）。无 schema 变更。验证：typecheck、lint、60 files / 599 tests、`verify:full` PASS。真实模型 E2E `NOT RUN`。
- 2026-12-05：v0.26，M2-4 mastery 接线：schema v5（5 张表 + 4 个模板）；`SqliteMasteryRepository` + `mastery-state` 纯状态机；`mastery.*` RPC 15 个方法与 `marvis mastery` CLI。错误码新增 `4020 mastery_unavailable` / `4024 mastery_not_found` / `4095 mastery_state`。闭卷题卷生成与独立 judge 留切片 4，`NOT RUN`。验证：typecheck、lint、58 files / 574 tests、`verify:full` PASS。
- 2026-12-05：v0.25，M2-3b 旧注入块投影接线：`TurnRunner` 在注入准备时读本会话日志里仍在 surface 的旧块（≤20），指令新增 `replacements`；`@marvis/memory-inject` 在第一步 `agent/pre-step` 先用核心 `user/message` + `surfaceOp replace` 重写旧块，再插入新块；替换 trace 用 `plugin:marvis/memory-inject-replace`。修正文档时机：注入准备在 `run()` 内、`budget.prepare` 后、`executeTurn` 前，不是 `run()` 前。补 Docker 旧卷升级路径说明（profile 不自动迁移）。

- 2026-12-03：v0.24，M2-3 记忆注入接线：`TurnRunner` 在 `run()` 内、`executeTurn` 前调 `MemoryInjectService`（active + scope + 阈值 + 加权排序 + 场景预算），把块写进 `<dshHome>/memory/inject-directives/<session>.json`（version=1，10 分钟过期，临时文件 + rename）；新增 `@marvis/memory-inject` 插件在第一步 `agent/pre-step` 注入 `source.kind='memory-inject'` 的 UserMessage 并写 `plugin:marvis/memory-inject` 插件记录（ignorable）；空块也写指令、读后即删、回合结束兜底删；注入准备失败写空指令覆盖并只记日志，不失败回合。profile / Dockerfile 加插件；根 `build` 补三个插件构建。验证：typecheck、lint、注入 / 指令 / 插件 / turn-runner / 抽取隔离单测，`verify:full`。
- 2026-12-02：v0.23，M2-2 触发接线：新增 `memory.extract` RPC（同步 `manual` 抽取，返回 run 记录；失败是 run 状态不是 RPC 错误）；`session.archive` 在 active → archived 转换时后台触发 `session_end`；gateway 监听后后台启动补跑（默认 10 个会话 / 扫描 50 个，无新事件不建 run）。验证：typecheck、lint、458 tests、`verify:full`。
- 2026-12-01：v0.22，M2-1b 记忆 RPC + CLI 审核命令：新增 `memory.list/get/search/confirm/reject/archive/forget/supersede/pin/unpin/update`；mutation 由 gateway 固定 `actor='user'`，`supersede` 同时 `confirmedByUser=true`；读与 mutation 默认脱敏，`include_sensitive=true` 才返回敏感原文；错误码加 `4010 memory_unavailable` / `4014 memory_not_found` / `4092 memory_state` / `4093 memory_permission` / `4094 memory_rejected`；CLI 加 `marvis memory ...`，`memory list` 默认 `status=candidate`。验证：typecheck、lint、memory RPC / CLI / app 单测、`verify:full`。
- 2026-11-30：v0.21，M1-6 备份：gateway 启动 + 每小时检查，每天一个 `daily-YYYY-MM-DD.tar.gz`（重启幂等）；内容为 `VACUUM INTO` 只读快照 + `dsh/sessions` + `dsh/marvis` + profile 配置 allowlist + `manifest.json`，明确排除 `.credentials.yaml` / `.env*` / `*.key` / `*.pem` / `node_modules`；归档先写临时名再 rename；保留 7 日 + 4 个 ISO 周代表；连续 2 次失败 `/health` 标 `backup:"degraded"`；新增 `pnpm restore <archive> --yes`（pre-restore 备份不触发清理、同卷临时名交换、旧数据 `.pre-restore-<ts>`，健康端点有响应时拒绝）。验证：typecheck、lint、331 tests、`verify:full`；临时 gateway 与容器 E2E 均自动备份并完成宿主机恢复往返（review 修复后复跑）；PR #3 CI `verify` + `docker` 通过。
- 2026-11-30：v0.20，M1-5 基础可观测：pino JSON 请求日志（request_id / status / duration / auth 元数据；redact 覆盖四层嵌套密钥，`err` 白名单序列化丢弃 HTTP `config` / `request`）；`onError` 记录 5xx stack 并返回 request_id；`/api/v1/usage?days=N` 从 dsh 日志异步重算 `usage_daily`（`totalTokens` 优先，与预算 `billedTokens` 对齐），`cost_usd` 恒 NULL；容器注入 `TZ`（默认 Asia/Shanghai）固定「日」边界；新增 `logger.ts` / `usage.ts` 与对应测试。验证：typecheck、lint、324 tests、smoke、临时 gateway 实跑；PR #2 CI `verify` + `docker` 通过。
- 2026-11-30：v0.19，M1-4 Docker 本地一键启动：多阶段 `Dockerfile`（runtime 非 root）；`compose.yaml` 只发布 `127.0.0.1:8787`，`/data` 与 `/workspace` 独立 bind mount，`AUTH_MODE=password`；entrypoint 播种 dsh profile 配置并软链 `node_modules`，避免在 bind mount 上复制大目录；`AUTH_PASSWORD_HASH` 在 `env_file` 中必须用单引号防 Compose 插值；`hash-password.ts` 剥离 PowerShell 管道带来的 BOM；CI 增加 `docker` build job。真实容器 E2E：密码登录、真实 provider 对话、`restart` 后 history 不变、Web 200。
- 2026-11-30：v0.18，Web 组件 / 集成测试：新增 `jsdom` + `@testing-library/react` + `@testing-library/user-event`（root devDependencies，运行时零影响）；覆盖 LoginScreen / Sidebar / Composer 交互与 `App` 的登录、会话恢复、发送、取消、SSE `resync`；fake `EventSource` 推帧。`vitest.config.ts` 纳入 `*.test.tsx` 并加载 `test-setup.ts`（补 jsdom 缺失的 `scrollIntoView`）。验证：typecheck、lint、308 tests、`vite build`。
- 2026-11-29：v0.17，Web 分层：`App.tsx` 从 875 行降到 122 行；新增 `useSessionEvents`（EventSource / ready / resync / 事件映射）、`useChatSession`（会话 / 发送 / 取消 / 恢复）、`components/*`（Sidebar / ChatPanel / MessageList / Composer / LoginScreen）与 `events.ts` / `format.ts`；协议类型与解析统一走 `packages/shared`。验证：typecheck、lint、287 tests、`vite build`。
- 2026-11-29：v0.16，删除 M0 兼容路由 `POST /api/v1/chat`、`/api/v1/chat/stream`；CLI / Web 统一走 `chat.send` + `/api/v1/events`。原先只经旧路由覆盖的 indexer / 预算预警 / budget 终帧测试迁移到 `TurnRunner` 与 `harness` 单测。

- 2026-11-29：v0.13，M1-3 Web：新增 React + Vite SPA（`apps/web`）：Cookie 同源登录、会话列表 / 历史、新会话 / 续聊、SSE 事件渲染、取消、重连与 `resync`；选中会话写入 `#session=<id>`，刷新 / 重新登录自动恢复；`resync` 按 seq 合并 fetch 期间到达的实时消息；取消失败回到运行态。SSE `ready` 增加 `active_turn_id`，打开正在运行的会话即可恢复运行态并取消；gateway 在 `apps/web/dist` 存在时托管静态文件并做 SPA fallback，`/assets/*` 内容哈希长缓存、`index` no-cache，`MARVIS_WEB_DIST` 可覆盖；POST 仅接受 `application/json`（415 兜底）；本地模式校验浏览器 `Origin` 为 loopback；根脚本加 `dev` / `web` / `build`，Web 使用独立 tsconfig 类型检查。验证：typecheck、lint、303 tests、`vite build`、临时端口 8899 静态 smoke（`/`、SPA fallback、真实 asset、缺失 asset 404、`/api` 与 `/api/*` 404、cache 头、JSON-only、Origin 校验）通过；真实浏览器交互与密码模式登录 NOT RUN。
- 2026-11-29：v0.12，M1-2 review 修复：`session.history` 把不可读的 sessions 目录 / 日志映射为 `4000`（只有确实不存在才是 `4004`），读取改为异步避免阻塞 SSE；CLI `resync` 用 `last_seq` 与已见 dsh seq 的较大值作游标，跳过历史已覆盖的实时消息；事件流 15s 未收到 `ready` 判失败；非 loopback `http://` 登录前警告明文传输；补全方法清单与 `source.kind` 过滤说明。
- 2026-11-29：v0.11，M1-2 CLI：CLI 从 M0 `/chat/stream` 迁到 `chat.send` + `/api/v1/events` + `chat.cancel`；新增 `session.history`（读 dsh JSONL，默认 50 条，`last_seq` 供 resync 去重）；SSE 新增 `replay=all` 供「先 send 后连」的新 session 重放 ring，`ready` 带 `mode`；`budget.warning` / `budget.exceeded` 补 `turn_id`，避免重放旧轮时误显示；CLI 实现 login / logout / config / chat / sessions / history / cancel / health / replay，token 0600 且按 URL 隔离。
- 2026-11-28：v0.10，M1-1c review 修复：`chat.send` 显式 `session_id` 先查索引，未知 → 4004（`client_msg_id` 重放优先）；`g:` SSE id 加进程 boot 标识，重启后的旧 id 不会误命中；排队 turn 取消立即 settle + `turn.end`（gate 槽位仍按全局串行释放）；增量索引不再用 user message 回填标题；`blocked` / 非用户 `aborted` 的 `turn.end` 改为 `error` + code。真实 provider 复验：新建 / 二次 send 均 `ok`，未知 session 4004，mid-turn cancel 只产生一个 `cancelled` 终帧。
- 2026-11-27：v0.9，M1-1c 真实 provider 验证：`chat.send` 后台执行 + `/api/v1/events` 逐事件推送 + `Last-Event-ID` 重放通过；mid-turn `chat.cancel` 返回 `cancelled=true`，`turn.end` = `cancelled`；`turn_id` 未知 / 非法参数分别返回 4004 / -32602；dsh 冷启动实测 21.8–28.0s，SDK 初始化超时改为默认 60s（`MARVIS_DSH_INIT_TIMEOUT_MS`）。
- 2026-11-27：v0.8，M1-1c 后台 turn 与独立 SSE：`chat.send` 立即返回 `{turn_id, session_id}`；`/api/v1/events` 按 session 广播 derived 事件，500 帧 ring 支持 `Last-Event-ID` 重放，缺口 `resync`；`chat.cancel` 对排队 turn 立即生效、对运行中 turn 通过 cancel directive + budget-guard 轮询 best-effort；确认 dsh SDK 无 cancel RPC，也没有 token 级 delta，SSE 按 step 发 `message.done`。
- 2026-11-27：v0.7，M1-1b 单用户鉴权：scrypt 密码哈希、HS256 JWT（web Cookie / cli Bearer）、CSRF、登录限流、本地 loopback 安全阀、1MB 请求体上限、安全响应头；取消 `session.create`，新会话由 `chat.send` 隐式创建。
- 2026-11-27：v0.6，M1-1a JSON-RPC 会话 API：标准 envelope / 错误码；`session.list` / `archive` / `resume` 接 `SessionRepository`；`session.create` / `chat.*` 留到下一刀；参数手写校验，Zod 延后。
- 2026-11-27：v0.5，M1-0 存储 / 会话索引：选定 Node 24 内置 `node:sqlite` + `SessionRepository`；启动扫描 dsh JSONL 重建 `gateway_sessions`，turn 后从事件增量更新；端口统一 8787。
- 2026-11-27：v0.4，补 M0 机制说明：gateway 职责、一轮调用顺序、RunGate 全局串行与同 session 409、TurnRegistry 的 owner / attach / settle / TTL / 重启边界；实测证据移到 [`M0-RETRO.md`](../M0-RETRO.md)。
- 2026-11-27：M0 当前实现入档：`/api/v1/chat` + `/chat/stream` 的 `clientMsgId` 幂等（TurnRegistry，owner / attach，5 分钟窗口，409 `client_msg_in_use`）、`sessionId` 先 resume 后新建、opencode-go（pi-ai，OpenAI-compatible）provider 配置、预算停止优先于 attempt 失败（`detail` 字段）；明确 gateway 重启会丢幂等窗口。
- 2026-11-25：gateway / cli / web / infra 对齐。决定：本地优先、云就绪；v1 入口 CLI + Web；Hono 薄 BFF；SSE + JSON-RPC；单用户 auth（local / password）；2 张投影表；Docker + Caddy；不用开源网关产品（Kong / LiteLLM / Open WebUI / Keycloak）；IM / 移动端延后。
- 2026-11-25：profile-serve 边界对齐（v1.x）：本地 stdio MCP 先行、`sensitive` 不返回、scope token、4 个只读 tool；备份路径统一为数据目录下 `backups/`。
- 2026-11-25：并入 profile-serve（v1.x 只读开放）；删除独立 `modules/profile-serve.md`。
- 2026-11-25：接口补 `chat.send` 的 `session_id` / `extra_budget` 与 SSE `budget.warning` / `budget.exceeded`；预算语义与字段见 [`budget-guard.md`](budget-guard.md)。
