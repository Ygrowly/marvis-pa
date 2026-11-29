# budget-guard · 预算守卫

> M0 第一个自研 dsh 插件。边界、口径、状态机、配置与验收。
> 状态：v0.16（2026-11-29，M0 legacy 路由已删除；预算帧只走 `/api/v1/events`）。

## 1. 边界

**拥有**

- 单轮模型步数预算（`maxSteps`）。
- 单轮墙钟时间预算（`maxTurnMs`）。
- 跨会话每日 token 预算（`dailyLimitTokens`）。
- 100% 强制停止；80% 预警的策略口径。
- 停止原因的结构化记录：`budget:steps` / `budget:time` / `budget:tokens`。
- 每轮预算指令（directive）的消费方：从网关读取本轮生效上限。
- 用户取消在 loop 内的执行：读 cancel directive，调 `agent.cancel({kind:'user'})`（best-effort，延迟 ≤250ms 或下一个 pre-step）。

**不拥有**

- 预警的传输与界面展示（gateway 发事件，CLI/Web 展示）。
- 模型路由 / 降级（M1）。
- 上下文压缩（M2）。
- token → 人民币换算与费用上限（M1 加价格表）。
- 工具权限 / 审批（M0 后续任务，`dsh-user-approval`）。
- 记忆 / coach / 评测策略。

**接口**

- 上游：gateway 在 `run()` 前写 `budget/directives/<sessionId>.json`；`chat.cancel` 时写 `cancel/directives/<sessionId>.json`。插件只读，不写共享状态。
- dsh：`agent/pre-step` 检查并取消 / 拒绝；`session/event` 观察 turn / step / usage；`ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure?.projectedTokens` 读取下一步 prompt 投影（`ctx.tokenMeter.contextPressure()` 不返回该字段）。
- 下游：停止原因写入 `turn/end.reason`（预算 = `aborted` + `hook` reason；用户取消 = `aborted` + `user`）；gateway 映射成 `budget_exceeded` / `cancelled`；CLI/Web 只负责展示。

## 2. 术语

| 术语 | 定义 |
|---|---|
| turn | 用户一次输入引发的完整回合；一个 turn 可包含多个 step。 |
| step | 一次模型请求的准备单位；工具调用后继续会产生下一个 step。 |
| attempt | 一次实际模型调用；一个 step 可能因重试产生多个 attempt。 |
| token 用量 | `inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`；包含重试。 |
| 每日 token | 本地自然日（`YYYY-MM-DD`，系统时区）内所有 session 的 token 用量之和。 |
| 预警 | 达到上限的 80% 时发一次提示，不停止。 |
| 停止 | 达到 100% 时拒绝下一步 / 取消当前 turn，turn 正常收尾。 |
| 日窗口 daily window | 本地自然日（`YYYY-MM-DD`，系统时区）；`dailyResetAt` 是次日 00:00。 |
| 用量完整 usage complete | attempt 带 `totalTokens` 或完整 cache 桶；否则记 `usage_missing`，日账本标不完整。 |
| 预算停止 vs 限流 | `budget:*` 只表示本地策略停止；供应商 429 / `RATE_LIMIT` 是 provider error，不是预算停止。 |

**为什么按 step 不按 turn**：成本发生在每次模型调用；一个用户 turn 可能触发多次工具调用和模型调用。按 step 才能直接阻止工具死循环。

**为什么 token 包含重试**：重试也是计费调用；只算成功消息会低估成本。

## 3. 口径与默认值

| 预算 | 默认 | 计数口径 | 预警 | 停止 |
|---|---:|---|---:|---|
| 单轮步数 | 8 step/turn | `agent/pre-step` 的 `step`（从 1 开始）；重试不增加 step | step 7 | step 9 开始前 |
| 单轮时间 | 10 min/turn | `turn/start` 到 `turn/end` 的墙钟；含工具时间与审批等待 | 8 min | 10 min 到点 |
| 每日 token | 300k token/day | 当日所有 session 的计费 attempt；含 cache / 重试 / 压缩摘要 | 240k | pre-step 输入必超 / attempt 后实际超 |

- 步数停止条件：`step > maxSteps` 时取消；`maxSteps=8` 允许 step 1..8（dsh 的 step 从 1 开始，已在源码确认）。
- 时间停止：定时器到点调用 `agent.cancel({ kind: 'hook', reason: 'budget:time' })`；工具执行中也会中断。
- token 预检（`agent/pre-step`）：`dailyUsedTokens + turnTokens + projectedNextPromptTokens >= dailyLimitTokens` 时取消。
  `projectedNextPromptTokens = ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure?.projectedTokens ?? 0`，只算下一请求的输入；输出未知，不放进预检。
  不要用 `measure().totalTokens`（它是请求+响应压力，不是下一请求 prompt）。`contextPressure` 缺 `projectedTokens`（首个请求尚无 provider 样本）时按 0 处理，不拿 `surfaceTokens`（不含 tools）冒充完整 prompt。
- token 事后检查（attempt / message）：`dailyUsedTokens + turnTokens >= dailyLimitTokens` 时处理。失败 attempt 立即取消，阻止重试；成功 message 标记 stop，当前 step 收尾，下一步 `pre-step` 停。
- 有界超支：预检只挡「输入本身都不够」；输出超支最多是一通成功响应的输出（投影低估时另加误差）。日账本按实际 attempt 入账，不把投影当账单。
- 预算停止与供应商限流分开：`budget:*` 只表示本地策略；供应商 429 / `RATE_LIMIT` 由 `dsh-llm-retry` 按 provider 策略重试，耗尽后映射 `provider_error`，不能报成 `budget_exceeded`。
- 预警只提示，不改变执行；同一 turn 同一预算最多一次；每日 token 预警每天最多一次。预警由 gateway 发（见 §4），插件不读 `warnAt`。

### 临时加预算

CLI：

```text
marvis chat --session session-... --extra-steps 4 --extra-minutes 5 --extra-tokens 100000 "继续把这个任务做完"
```

- `--extra-steps`：只放宽本轮步数。
- `--extra-minutes`：只放宽本轮时间。
- `--extra-tokens`：只放宽本轮对「当日上限」的检查，不修改日账本；本轮结束后恢复基础日上限。
- gateway `chat.send` 的 `extra_budget` 形如 `{ steps?: number, minutes?: number, tokens?: number }`；CLI `--extra-*` 映射到这三个字段。
- 生效上限 = `min(基础值 + 额外值, 硬上限)`。若 `基础值 + 额外值 > 硬上限`，gateway 返回 400 `budget_extra_exceeds_hard_cap`，不静默截断。硬上限：`hardMaxSteps=32`、`hardMaxTurnMs=3600000`、`hardMaxDailyTokens=1000000`。
- 额外值必须为正整数；`--extra-minutes` 以分钟为单位换算成毫秒。
- 额外预算只对本次 `run()` 生效，不写全局配置；继续同一 session 用 `--session`（gateway 调 `resumeSession`），不带则新开 session。
- 额外预算的校验以 gateway 为准；CLI 只做同规则的前置提示。
- 加预算后：steps / time 的 turn 级预警在新一轮按新上限重新计；每日 token 预警仍保持「每天一次」，不因加预算重复。
- 实现（2026-11-27）：gateway `resolveLimits(extra, base)` 做校验与分钟→毫秒换算；请求体 `extraBudget: { steps?, minutes?, tokens? }`；`base + extra > 硬上限` 返回 400 `budget_extra_exceeds_hard_cap`，不静默截断；空对象等同未传。

## 3.1 参考实现（只留影响本模块的结论）

> 2026-11-25 对齐 Claude Code / Codex / dsh。Claude Code 官方页面正文本次未能直接打开（WebFetch 被拦），标「二手」的条目来自搜索摘要与镜像，未在本机复现（NOT VERIFIED）；dsh 条目来自本地安装包源码 / README；Codex 条目来自公开文档与 issue。

| 来源 | 事实 | 对本模块的决定 |
|---|---|---|
| Claude Code（二手） | `--max-turns` / SDK `maxTurns` 只对 print/SDK 生效；`--max-budget-usd` / `maxBudgetUsd` 按客户端估算，可能超出一通调用；超限返回 `error_max_turns` / `error_max_budget_usd` | 保留「步数 + 金额」双轨；M0 用 token 代理金额；交互模式也要有预算；停止原因结构化 |
| Claude Code（二手） | 订阅额度是 5h 滚动 + 周限额；接近上限有 "Approaching..." 横幅；响应中途触限会 "wrapping up" 收尾；没有成本阈值 hook。`maxBudgetUsd` 是事后结算，可能超一通响应 | 80% 预警由 gateway 发；日窗口带 `dailyResetAt`；token 采用两段式：输入必超才预检停，成功响应收尾（见 §4） |
| Claude Code（二手） | 没有 agent-loop 级墙钟超时；`API_TIMEOUT_MS` 只限制单次 API 拿到响应头；Bash 有独立 timeout | `maxTurnMs` 是 turn 级墙钟，不替代单请求超时；单请求超时归 dsh 适配器 / `dsh-timeout`（待验证 sdk-minimal 配置） |
| Codex（公开文档） | 没有 `max_turns`；`codex exec` 没有 `--max-turns` / `--timeout`，外部只能用 timeout/SIGKILL | 外部 kill 丢结构化停止原因、可能留半截 turn；我们用 in-loop `agent/pre-step` + `agent.cancel`，保证 `turn/end` 可解释 |
| Codex（公开文档/源码） | `features.rollout_budget.limit_tokens` + `reminder_interval_tokens`；`goals.max_goal_token_budget`；`SessionBudgetExceeded`；`RateLimitExceeded` 可重试 | token 预算 + 周期提醒是成熟做法；v1 只做 80% 一次提醒（避免噪音），多阈值 / 按目标预算延后；预算停止与供应商限流必须分开 |
| Codex（issue #45444） | 活跃长 turn 触限时会被停止，是否允许收尾有争议 | 明确停止时机：步数在下一步前停、时间立即停、token 在观察到 100% 时停；不伪造成功 |
| dsh agent-loop（本地） | README 明确没有内置 turn budget；要求从 `agent/pre-step` / `agent/turn-stopping` 等生命周期扩展点实现 | 自研插件是正确位置；不碰内核 |
| dsh token-meter（本地） | `contextPressure.projectedTokens` 是下一请求 prompt 投影；`measure().totalTokens` 是请求+响应压力；`deriveTurnTokenUsage` 精确到 attempt，重试计费 | token 预检用 `projectedTokens`（只算输入），不要用 `measure().totalTokens`；日账本按 attempt 累加 |
| dsh llm-retry（本地） | 正常模式 5 次重试，重试在同一 open turn 内重跑同一 step，每次重试都是计费请求；取消会中止 backoff | step 预算不因重试增加；token 预算必须含重试；`agent.cancel` 能打断重试（待验证） |
| dsh compaction（本地） | 上下文压力阈值默认 0.8；摘要是一次额外 LLM 调用，`compaction/summary` 事件的 `usage` 可选；直接 `ctx.llm.stream()` 不产生 `assistant/message` | 日账本要计 `compaction/summary` 的 `usage`；`agent/pre-step` 监听用 `{ prepend: true }` 固定预算检查在压缩前（进程内验证待做） |
| dsh timeout（本地） | `deadline` 只发信号，调用方自己终止；`timeoutOf` 区分本地超时与上游取消 | 定时器到点必须调用 `agent.cancel`，不能只 race promise；用 `{kind:'hook', reason}` 区分预算与用户取消 |

**结论**：三家都没有可直接照搬的「turn 级三预算」：Claude Code 的 `maxTurns` 只覆盖 print/SDK，不覆盖交互模式；Codex 没有 turn 预算；dsh 没有内置预算，本地安装树里也没有现成的 budget/quota 插件（只有 token-meter / llm-retry / timeout / compaction 这些原语）。共同点是——预算必须在 agent loop 内执行、停止原因必须结构化、重试/压缩都要计入成本。M0 因此采用「3 个预算 + 2 个触发点 + gateway 预警」；token 采用两段式（输入预检 + 事后结算）；M1 加价格表，M2 加压缩记账。

来源：[Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)、[Agent SDK agent loop](https://code.claude.com/docs/en/agent-sdk/agent-loop)、[usage limits](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work)、[Codex config](https://learn.chatgpt.com/docs/config-file/config-reference)、[Codex issue #45444](https://github.com/openai/codex/issues/45444)；dsh 本地包 README：`dsh-agent-loop` / `dsh-token-meter` / `dsh-llm-retry` / `dsh-compaction-basic` / `dsh-timeout`。

## 4. 状态机 / 生命周期

### 单轮

```text
idle
  -> turn/start：读取 directive（缺失/过期/损坏 -> 插件默认值）；启动时间定时器；turnTokens=0
  -> agent/pre-step：
       now >= dailyResetAt            -> dailyUsed=0（新的一天）
       stopRequested                 -> cancel('budget:tokens') + reject
       now >= deadline               -> cancel('budget:time') + reject
       step > maxSteps               -> cancel('budget:steps') + reject
       dailyUsed + turnTokens
         + projectedNextPromptTokens >= limit
                                     -> cancel('budget:tokens') + reject
       else                          -> next()
  -> assistant/attempt（失败 attempt）：
       累加 turnTokens；若 dailyUsed + turnTokens >= limit -> cancel('budget:tokens')（阻止重试）
  -> assistant/message（成功 step）：
       累加 turnTokens；若 dailyUsed + turnTokens >= limit -> stopRequested=true（本步收尾，下一步 pre-step 停）
  -> compaction/summary：累加；若超限 -> cancel('budget:tokens')
  -> turn/end：清理定时器；清理本轮状态
```

- `pre-step` 里取消的同时返回 `{ kind: 'reject' }`；只返回 reject 不 cancel 会得到 `blocked`，不是预算停止（dsh 源码行为）。所以 **pre-step 必须先 `agent.cancel` 再 reject**。失败 attempt / compaction 没有 pre-step 可返回，只 `cancel`；成功 message 只标记，下一步 pre-step 再 cancel + reject。
- 停止原因：`budget:steps` / `budget:time` / `budget:tokens` / `user`。
- turn 结束形态：预算 = `turn/end.reason = { kind:'aborted', reason:{ kind:'hook', reason:'budget:*' } }`；用户取消 = `{ kind:'aborted', reason:{ kind:'user' } }`。
- `agent.cancel` 默认清空该 turn 的排队消息。M0 CLI 一次一个 prompt，不受影响；Web 并发输入在 M1 处理。

**用户取消（best-effort）**

```text
gateway: chat.cancel(turn_id)
  -> 排队中：直接置 cancelRequested，不启动 run
  -> 运行中：写 cancel/directives/<sessionId>.json {turnId, expiresAt}
budget-guard: turn/start 时起 250ms 轮询
  -> 读到 cancel.turnId == 本轮 turnId 且未过期
  -> agent.cancel({kind:'user'})；pre-step 同样检查一次
  -> turn/end = aborted/user；gateway 发 turn.end {status:'cancelled'}
```

- dsh SDK 没有暴露 cancel RPC；插件轮询是跨进程（gateway → dsh runtime）唯一不碰内核的通道。
- `turnId` 从 budget directive 带入；不匹配 / 过期 / 损坏的 cancel 一律忽略，避免上一轮的文件误杀下一轮。
- 取消不保证零成本：已发出的模型请求可能继续到返回；最多多跑一个 step。工具执行中的中断由 `agent.cancel` 负责（与时间预算同一路径）。

**停止时机（按预算类型）**

- 步数：只在 `agent/pre-step` 停，绝不打断当前 step。
- 时间：到点立即停，包含工具执行中。
- token：`agent/pre-step` 只挡「下一请求输入必超」；失败 attempt 实际超限立即停（防止重试风暴）；成功 message 实际超限只标记 `stopRequested`，让当前 step 收尾，下一步 `pre-step` 停。已流式输出的内容可能已到客户端；成功收尾的 turn 可以是 `completed`，gateway 仍记录超支并阻止下一轮。

**turn/end 映射**

| `turn/end.reason` | gateway（HTTP / SSE） |
|---|---|
| `completed` | `ok` |
| `aborted` + `hook:budget:*` | HTTP 429 `budget_exceeded`；SSE `budget` |
| `aborted` + `user` | SSE `cancelled` |
| `aborted` + parent / disposed / 其它 hook | SSE `error` + code `turn_aborted` |
| `blocked` | SSE `error` + code `blocked` |
| `error` | `harness_error` |

完整 SSE 字段见 [`gateway.md`](gateway.md) §3.2。

**directive 缺失/过期**

- 用插件默认值继续（fail-safe），不当作无限制；日志记 `budget_directive_missing`。
- 无 directive 时没有跨 session 日账本，每日 token 只能按本 turn 计；这是 standalone 模式的已知限制，M0 只经 gateway 使用。

**对外事件（gateway -> CLI/Web）**

`/api/v1/events` 的预算帧（M1 起的 CLI/Web）：

- `budget.warning`：`{ turn_id, budget, used, limit, ratio, resetsAt? }`；不停止，同一 turn 同一预算最多一次，每日 token 每天最多一次。
- `budget.exceeded`：`{ turn_id, budget, used, limit, resetsAt?, hint, detail? }`；SSE 展示用；同一轮同时以错误码 `budget_exceeded` 返回。
- 同一 turn 既有 `budget:*` 停止又有 attempt 失败时，先判预算：返回 429 `budget_exceeded`，失败原因放 `detail`，不报 502 `harness_error`。预算停止是本地策略结论，不能因为停止动作伴随的 provider 错误而改变。
- `used` / `limit` 对时间用毫秒，对步数 / token 用个数；`resetsAt` 只在每日 token 上出现。
- 实现（2026-11-27）：每日 token 预警在 `prepare` 后立即发（SSE 首条 `budget.warning`）；step / time 预警在 turn 内由 gateway 观察 `step/start` 与 80% 墙钟定时器发出；都不停止。预警去重状态只在 gateway 内存，重启后可能重复一次。
- `used` 口径：steps 取本轮 `step/start` 事件数；time 取本轮 `turn/start` → `turn/end` 的毫秒差；tokens 取 directive 的 `dailyUsedTokens` 快照 + 本轮 `record` 记账值（可能超过 `limit`，属有界超支）。

### 每日账本与 directive（gateway）

**分工**

| 角色 | 拥有 | 不拥有 |
|---|---|---|
| gateway | 日账本、生效上限、预警、directive 写 / 删 | loop 内拦截 |
| budget-guard | `turn/start` 读快照；pre-step / attempt / message / compaction 检查与停止 | 扫描日志、写账本、UI |

一句话：**gateway 算账，插件刹车**；directive 是两者之间的一次性快照。

**一轮时序**

```text
request
  │
  ▼
[RunGate 拿锁]                  ← 排队期间不写，避免 directive 先过期
  │
  ▼
prepare()
  ├─ scan $DSH_HOME/sessions/**/session.v4.jsonl（当日）
  ├─ + pending（已发生、可能未落盘）
  ├─ dailyUsedTokens
  ├─ limits = base + extra（超硬上限 → 400）
  └─ write directive（budget/directives/<id>.json，tmp + rename）
  │
  ▼
dsh turn/start → plugin 读一次 directive
  │
  ▼
agent loop → pre-step / attempt / message / compaction 检查
  │
  ▼
record(result.events) → pending（turnTokens 供 429 展示）
  │
  ▼
finally: delete directive, release
```

**日账本计什么**

| 事件 | usage 来源 | 备注 |
|---|---|---|
| `assistant/message` | `data.usage` | 成功 step |
| `assistant/attempt` | stream 最后一个 usage chunk | 失败 / 重试 |
| `compaction/summary` | `data.usage` | 压缩摘要 |

- 同一 attempt 只会以 message 或 attempt 之一落账；usage 缺失 / 坏行 / 不可读文件都计数并告警，不静默。
- 日界 = 本地自然日，按 `event.time`；跨午夜由 `pre-step` 归零，下一轮 directive 重给快照。
- 按实际 attempt 入账，不拿投影当账单（预检只挡输入必超，输出在响应后才知道）。

**pending 覆盖层**

```text
磁盘扫描 key ─┐
              ├─ 合并 → dailyUsedTokens
pending key ──┘
下次 prepare：扫描命中同一 key → 删 pending（磁盘为准）
```

- dsh 日志约 200ms 批量落盘；pending 只补这段窗口，不写盘、不跨重启。
- key = `sessionId:seq`（无 seq 用 time）。

**为什么这样选**

| 选择 | 原因 | 代价 |
|---|---|---|
| 每轮扫描，不做进程内增量 | 幂等自愈：重启 / 崩溃 / 漏事件不漂移 | O(当日事件数)，M0 单用户可接受 |
| RunGate 全局串行 | 账本非实时预留，并发会基于同一快照超支 | 吞吐 1，M1 预留后放开 |

- M0 日账本不写 SQLite；[`gateway.md`](gateway.md) §5 的 `usage_daily` 是 v1 投影。
- M0 不处理 fork / seeded 继承前缀；当前 gateway 不 fork。

## 5. 数据模型

### Directive（gateway 写，插件读）

路径：`$DSH_HOME/budget/directives/<sessionId>.json`

```json
{
  "version": 1,
  "sessionId": "session-...",
  "turnId": "turn-...",
  "issuedAt": 1760000000000,
  "expiresAt": 1760000660000,
  "maxSteps": 8,
  "maxTurnMs": 600000,
  "dailyUsedTokens": 123456,
  "dailyLimitTokens": 300000,
  "dailyResetAt": 1760025600000
}
```

- 字段语义：`dailyUsedTokens` 是 turn 开始前的快照；本轮用量由插件累加，避免与 gateway 日账本重复计数。`expiresAt = issuedAt + maxTurnMs + directiveGraceMs`（默认 grace 60s）；插件在 `turn/start` 读一次，只比较 `expiresAt`。
- `turnId` 可选：`chat.send` 的新 turn 会带；M0 兼容路由可省略。插件只在 cancel 匹配时用。
- 插件的校验：缺失 / 过期 / 损坏 / 超硬上限一律回退默认值并记 `budget_directive_missing`；硬上限在插件侧再校验一次，防止文件被篡改放大预算。
- 写入 / 删除时机与失败处理见 §4；directive 不含密钥、不写模型可见内容。

### Cancel directive（gateway 写，插件读）

路径：`$DSH_HOME/cancel/directives/<sessionId>.json`

```json
{
  "version": 1,
  "sessionId": "session-...",
  "turnId": "turn-...",
  "issuedAt": 1760000000000,
  "expiresAt": 1760000060000
}
```

- TTL 60s；gateway 在每轮开始前 / 结束后删除，插件不删除。
- 校验：`sessionId` 匹配、`turnId` 非空、未过期；运行中的 turn 只接受与本轮 `turnId` 相同的取消。

### 插件配置（profile patch）

```yaml
- insert:
    - id: budget-guard
      name: '@marvis/budget-guard'
      config:
        directivesDir: !!js dshHomePath('budget/directives')
        cancelDir: !!js dshHomePath('cancel/directives')
```

- `cancelDir` 可选；不配则不启用用户取消轮询，预算行为不变。
- 插件入口 `plugins/budget-guard/src/plugin.ts`：`name = 'budget-guard'`、`inject = ['agents', 'sessionProjections']`、`apply(ctx, config)`；`agent/pre-step` 监听用 `{ prepend: true }`，先于 compaction 的 pre-step。
- 基础预算 / 硬上限是代码常量（`DEFAULT_LIMITS` / `HARD_CAPS`），不是插件配置；否则改 profile 就能放大上限。gateway 通过 directive 在硬上限内给出本轮生效值。
- 安装：`dsh plugin --profile sdk-minimal add link:<repo>/plugins/budget-guard`，再在 profile 用户层 `cordis.patch.yml` 加上面的 insert；也可用 SDK `DeepSeekHarness({ patches: [...] })` 做一次性叠加。
- 卸载：移除 insert（以 patch 为准），再 `dsh plugin remove @marvis/budget-guard`；pnpm 可能留下 `node_modules` link，但不影响未 insert 的启动。
- 插件包放 `plugins/budget-guard`，构建为 `dist/plugin.js`，以标准 dsh-plugin 形态加载。
- 预警阈值 0.8 固定在 gateway（M1 可配）；插件不读 `warnAt`。
- `directiveGraceMs` 是 gateway 写入时的常量，不在插件配置里；插件只比较 `expiresAt`。
- 不再有 `outputReserve` 配置：token 预检只算下一请求输入，输出按实际 attempt 结算。

## 6. 与其它模块的边界

- **gateway**：预算策略所有者、日账本、预警、CLI 参数校验、directive 写入、M0 全局 run 串行化；不直接调用 dsh 内部 API。
- **dsh runtime**：提供 `agent/pre-step`、`session/event`、`sessionProjections`（`contextPressure` 投影）；插件不改内核。
  - `dsh-llm-retry`：重试在同一 step 内产生多个 attempt；step 预算不增加，token 预算计入每次 attempt；`agent.cancel` 会中止 backoff / 重试。
  - `dsh-compaction-basic`：摘要调用计入日账本（`compaction/summary` 事件的 `usage`）；budget-guard 的 `agent/pre-step` 用 `prepend` 排在压缩之前，避免接近上限时先发生一次压缩调用。
- **cli**：`chat` 解析 `--session` / `--extra-*` 后走 `chat.send`；从 SSE 显示 `budget.warning` / `budget.exceeded`，按 `turn_id` 过滤旧轮；不自己算预算。
  - `budget_exceeded` 退出码 3；取消 / Ctrl-C 130；其它错误 1；成功 0。
  - gateway error 带 `code` / `budget` / `hint`，CLI 不解析自然语言。
- **eval**：预算停止事件可作为 trace / badcase 数据；不修改预算策略。
- **记忆 / coach**：不感知预算实现，只在被停止时收到明确的用户提示。
- **供应商限流**：`RATE_LIMIT` 不属于本模块；由 dsh provider 重试 / 上层降级处理，gateway 映射 `provider_error`。

## 7. v1 范围 / 延后 / 待验证

**v1 范围**

- 单轮步数、单轮时间、每日 token。
- 80% 预警（gateway 发）、100% 停止（插件执行）。
- 用户取消（gateway 写 directive，插件 best-effort 执行）。
- CLI `--session` / `--extra-steps` / `--extra-minutes` / `--extra-tokens`。
- 停止原因结构化，预算停止与供应商限流分开。
- 日账本计入重试与压缩摘要；usage 缺失可观测。
- 插件通过 profile patch 独立安装 / 卸载。

**延后**

- 模型降级（M1）。
- 上下文压缩（M2）。
- token → 人民币价格表与每日费用上限（M1）。
- 多阈值提醒（如 95%）/ 按目标预算（类似 Codex `goals.max_goal_token_budget`）。
- 预算查询命令（类似 Claude Code `/usage`）与状态栏。
- Web 端预算设置 / 继续按钮（M1）。
- 审批等待是否计入墙钟（M1 决定；M0 计入）。
- 跨设备 / 云端日账本（M1.5）。

**已实测（2026-11-26，sdk-minimal profile + 本地 `link:` 安装）**

- `dsh loader` 能从 profile 解析构建后的 `@marvis/budget-guard`（`dist/plugin.js`）；`--dump-config` 显示 insert，插件 `apply` 正常挂载。
- directive 读取 → `agent/pre-step` 的 token 预检命中（`dailyUsedTokens = dailyLimitTokens = 300000`）→ `agent.cancel({kind:'hook', reason:'budget:tokens'})` + `{kind:'reject'}`；SDK 结果 `finishReason = 'aborted'`，`turn/end.reason = {kind:'aborted', reason:{kind:'hook', reason:'budget:tokens'}}`；事件只有 `turn/start`、`turn/end`，没有 `step/start` 和 provider 请求。
- gateway 日账本 → directive → 插件端到端：伪造当日 300k usage 日志后请求 M0 兼容路由 `/api/v1/chat`（M1 已删除；现由 `TurnRunner` 单测覆盖等价路径），返回 429 `budget_exceeded` / `tokens`；该 session 日志只有 `turn/start` / `turn/end`，没有 `step/start` 或 provider 请求。
- 80% 每日 token 预警端到端：当日 240k / 300k → SSE `budget.warning`（`used 240000 / limit 300000 / ratio 0.8`）；同日第二次请求不再发（进程内去重）。
- 额外预算端到端：当日 350k 时带 `extraBudget.tokens=100000` → 生效上限 400k，发 87.5% 预警且不停止（继续到 provider）；不带额外预算 → SSE `budget.exceeded`（`used 350000 / limit 300000`）。
- CLI 退出码：预算停止 → exit 3（stderr 打印 hint）；带 `--extra-tokens` 放行、provider 失败 → exit 1。
- `ctx.sessionProjections.snapshot(session, ['contextPressure'])` 在首次 pre-step 可调用；首轮无 provider 样本时按 0 处理。
- 安装 / 卸载命令可用；卸载后 pnpm 可能留下 `node_modules` link，以移除 profile patch 的 insert 为准。

**已实测（2026-11-27，真实 provider / opencode-go）**

- step 预算：9 文件任务在第 9 步前停止；日志 `step/start` ×8、`turn/end = aborted / hook:budget:steps`，网关 429 `budget_exceeded` / `steps` / used 8 / limit 8；本轮 usage 16,960。
- token 预检：隔离 home 写入 300k 当日合成用量后（账本 410,704 / 300,000，含其它演练用量），下一次真实请求在 provider 调用前停止；日志只有 `turn/start` / `turn/end = hook:budget:tokens`，无 `step/start`。
- 成功 message 超限：合成 299k + 真实 message 1,084 = 300,084；step 1 的工具调用正常收尾，下一步 pre-step 停止，`turn/end = hook:budget:tokens`；有界超支 84。
- 真实 usage 入账：`assistant/message` 的 `totalTokens` 进入日账本。
- resume：真实 mid-turn kill 后 gateway 重启，`resumeSession` 恢复历史，模型回答出上一轮口令；`--session` 续聊可用。

**仍未验证**

- 用户取消的真实 provider 端到端已验证（2026-11-27，opencode-go / `deepseek-v4.1-flash`）：mid-turn `chat.cancel` 返回 `cancelled=true`，SSE 随后收到 `turn.end {status:"cancelled", finish_reason:"aborted"}`，且没有 `message.done`；排队 turn 的取消仍只有单测覆盖。
- 失败 attempt 的 cancel / replay：provider refusal 未稳定复现。
- `compaction/summary` 的 `usage` 与 prepend 顺序：compaction 属 M2，真实触发 NOT VERIFIED。
- `assistant/attempt` 重试时最后一个 usage chunk 的完整性。
- provider 单请求超时 / in-flight cancel；第二个 provider 的实际切换。
- 时间预算 100% 停止（10 分钟）未单独演练；步数 / token 已覆盖。

## 8. 变更记录

- 2026-11-29：v0.16，删除 M0 legacy `/api/v1/chat` / `/chat/stream` 后，预算帧与 `turn_id` 只存在 `/api/v1/events` 一条路径；清理「非流式响应带 warning」的旧描述。

- 2026-11-29：v0.15，明确 `budget.warning` / `budget.exceeded` 的 `turn_id` 只承诺用于 `/api/v1/events`；M0 legacy `/api/v1/chat/stream` 预算帧保持旧形状，迁移完成后删除。
- 2026-11-29：v0.14，SSE `budget.warning` / `budget.exceeded` 补 `turn_id`；CLI 迁移到 `chat.send` + `/api/v1/events` 后按它过滤 ring 重放的旧轮事件。
- 2026-11-28：v0.13，用户取消对齐 dsh 自带 stop：`agent.cancel({kind:'user'})` 清空该 turn 的排队消息（去掉 `keepInbox`）；`turn/end` 映射表与 gateway SSE 状态对齐。
- 2026-11-27：v0.12，用户取消端到端验证（真实 provider）：mid-turn `chat.cancel` → `turn.end` = `aborted/user` → SSE `cancelled`；排队取消仍为单测覆盖。
- 2026-11-27：v0.11，用户取消：cancel directive（`cancelDir` 配置）纳入插件；250ms 轮询 + pre-step 检查，`agent.cancel({kind:'user'})`；budget directive 增可选 `turnId` 防上一轮取消误杀下一轮。
- 2026-11-27：v0.10，补「每日账本 + directive」机制说明：职责分工、一轮 8 步时序、pending 覆盖层、计数口径、为什么扫描而非进程内累加；directive 数据模型去重。
- 2026-11-27：v0.9，真实 provider（opencode-go / `deepseek-v4.1-flash`）实测：step 8/8 停止、token 预检停止、成功 message 超限后下一步停止（超支 84）、真实 usage 入账、mid-turn kill 后 resume；失败 attempt / compaction / 时间预算仍未验证。
- 2026-11-27：v0.8，预算停止优先于 attempt 失败：同时出现 `budget:*` 与 provider 错误时仍返回 429 `budget_exceeded`，失败信息放 `detail`（流式同理）；gateway 单测覆盖非流式 / 流式两条路径。
- 2026-11-27：v0.7，预警 / 临时加预算 / 串行化落地：每日 token 80% 预警（prepare 后发一次，每天一次）、turn 内 step / time 预警（SSE）；`extraBudget` + `resolveLimits`（超硬上限 400，不截断）；`budget.exceeded` 补 `used` / `limit` / `resetsAt`；CLI `--session` / `--extra-*` 与退出码 3；`RunGate` 全局 run 串行化 + 同 session 409 `session_busy`。
- 2026-11-26：v0.6，gateway 日账本 + directive 落地：每轮扫描当日日志、pending 覆盖 dsh 200ms 持久化窗口、按 `(sessionId, seq)` 去重；directive 写失败 fail-closed；`turn/end` 预算停止映射为 429 `budget_exceeded` / SSE `budget.exceeded`；端到端验证在 provider 请求前停止。
- 2026-11-26：v0.5，进程内最小 turn 实测：profile 安装 + insert 加载、directive 读取、token 预检 `cancel + reject` 落成 `turn/end` = `aborted` / `hook budget:tokens`，无 `step/start` 或 provider 请求；补安装 / 卸载说明。
- 2026-11-26：v0.4，dsh 插件入口接线：`apply(ctx)` / `inject` / `session/event` / `session/disposed` / `agent/pre-step`（`prepend`）；投影改用 `sessionProjections` 的 `contextPressure`；插件配置只留 `directivesDir`，基础预算与硬上限固定为代码常量；构建到 `dist/`。
- 2026-11-25：v0.3，token 预算改为两段式：`pre-step` 只预检下一请求输入；失败 attempt 立即停，成功 message 收尾后下一步停；移除 `outputReserve` 硬停止。
- 2026-11-25：v0.2，参考 Claude Code / Codex / dsh 对齐：预警归 gateway、预算停止与供应商限流分开、日窗口 `dailyResetAt`、重试/压缩计入日账本、CLI `--session` 继续、停止时机按预算类型区分。
- 2026-11-25：v0.1，口径定稿：按模型步数；8 步/轮、10 分钟/轮、300k token/天；80% 预警、100% 停止；CLI 临时加预算。
