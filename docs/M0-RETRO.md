# M0 复盘 · 学习与面试

> 只记需要记住的模型、流程、原因和面试讲法；规范细节见 `modules/*.md`。

## 1. 一页链路

```text
CLI / Web
   │ HTTP / SSE
   ▼
gateway（单进程）
   ├─ TurnRegistry   幂等：clientMsgId
   ├─ RunGate        串行：一次一个 run
   ├─ BudgetLedger   日账本：扫描 + pending
   └─ directive ─────────────┐
   ▼                         │ 快照
dsh agent loop ◄──── budget-guard（loop 内刹车）
   ├─ session JSONL（真相）
   └─ marvis-tools（L1 / L2 / L3）
```

配置：`.env`（key）→ profile（provider）→ `MARVIS_WORKSPACE`（cwd）→ `DSH_HOME`（数据）。

## 2. 核心对象

| 对象 | 一句话 | 记住 |
|---|---|---|
| turn | 一次用户输入 | 一个 turn 含多个 step |
| step | 一次模型请求准备单位 | 步数预算按 step；重试不加 |
| attempt | 一次实际模型调用 | token 按 attempt；重试也计费 |
| directive | gateway 写给插件的预算快照 | turn 开始读一次 |
| 日账本 | 当日所有 session 的计费 token | 扫描 + pending |
| TurnRegistry | `clientMsgId` 幂等窗口 | owner / attach；进程内 |
| RunGate | 全局 run 串行队列 | 同 session 第二个 409 |
| session JSONL | 事件真相 | 恢复 / 审计 / 记忆原料 |

会话事件顺序：

```text
turn/start → step/start → assistant/message（成功）
                         └ assistant/attempt（失败 / 重试）
             compaction/summary（压缩摘要，另计）
           → turn/end（reason）
```

## 3. 一轮请求

```text
CLI                gateway                         dsh / plugin
 │ POST              │                               │
 ├──────────────────>│ validate                      │
 │                   │ clientMsgId hit? → attach     │
 │                   │ session busy? → 409           │
 │                   │ session(id): resume-first     │
 │                   │ gate.enter → queue            │
 │                   │ turns.begin                   │
 │                   │ await lock → budget.prepare   │
 │                   │   scan + pending → directive ─┼─> turn/start 读一次
 │                   │ session.run ─────────────────>│ loop
 │<── SSE ───────────┤ record / map result           │
 │                   │ finally: clear + release      │
```

记忆点：**HTTP 请求 → 受管 turn**；断线不会取消 turn，重试只 attach。

## 4. 预算与 directive

```text
三档：
steps  8 / turn       pre-step step > 8 ? stop
time   10 min / turn  timer 到点 ? stop
tokens 300k / day     pre-step 输入必超 ? stop
                      attempt 失败后实际超 ? stop
                      message 成功后实际超 ? 收尾，下一步停
```

```text
prepare: scan 当日 JSONL + pending → dailyUsed → write directive
run:     plugin 读一次 → loop 内 cancel + reject
record:  result.events → pending
finally: delete directive
```

- 80% 预警由 gateway 发；插件只管 100% 停止。
- 有界超支：预检只挡输入，输出响应后才知道。

## 5. 断线与恢复

```text
断线：
CLI ──id=abc──> gateway（owner）──run──> dsh
CLI ──id=abc──> gateway.attach ──> same outcome
                  └ 只补 session + 终态帧

崩溃：
kill → JSONL 保留 → 重启 → resumeSession → 补 turn/end interrupted
```

| 情况 | 结果 |
|---|---|
| 同 id 进行中 | attach，不第二次 run |
| 同 id 已结束 | 返回缓存 outcome（5 分钟） |
| 同 id 换 session | 409 |
| gateway 重启 | 窗口丢失 → 可能新 turn |

## 6. 工具权限

| 级别 | 例子 | 行为 |
|---|---|---|
| L1 读 | `file_read` | 自动 + 审计 |
| L2 写 | `memory_note` | 必须 approved；无审批 fail-closed |
| L3 出本机 | `web_search` | 必须 approved；无审批 fail-closed |

## 7. 为什么这样设计

| 决策 | 原因 | 代价 |
|---|---|---|
| 预算放插件 | 只有 loop 内能拦住下一次调用 | 需要 directive 交接 |
| directive 用文件 | 单向快照，插件不写账本 | 过期 / 残留要处理 |
| 日账本每轮扫描 | 幂等自愈 | O(当日事件数) |
| RunGate 串行 | 账本非实时预留，避免并发超支 | 吞吐 1 |
| TurnRegistry 内存 | M0 单进程，5 分钟够重连 | 重启丢窗口 |
| 工具 fail-closed | 缺依赖变可见故障 | L2 / L3 无审批不可用 |
| resume-first | `session(id)` 不恢复历史 | 失败要 fallback |

**如果重造**

- 先定 turn / step / attempt 与事件日志读取，再写路由；否则恢复和预算都要返工。
- 启动时统一 workspace / provider / `.env` 并 fail fast；cwd 问题往往到真实工具调用才暴露。
- 幂等窗口按可替换接口设计，或直接持久化；内存版只能覆盖单进程重连。

## 8. 易错点

| 容易误解 | 实际 |
|---|---|
| `session(id)` 等于恢复 | 不是；要 `resumeSession` |
| 预算停止是 provider 错误 | 不是；本地策略，429 + `detail` |
| 重试就是再发一次 | 不是；同 `clientMsgId` attach |
| pnpm cwd 就是 dsh cwd | 不是；启动统一 `MARVIS_WORKSPACE` |
| message 超限立刻切断 | 不是；当前 step 收尾，下一步停 |

## 9. 怎么讲（面试）

**30 秒版**：M0 把 dsh 会话日志、预算插件、gateway、CLI 串成可恢复链路——turn 由 gateway 托管，预算在 loop 内用 `pre-step` + `cancel` 强制执行，断线用 `clientMsgId` 认领同一 turn，重启用 `resumeSession` 恢复上下文。

| 追问 | 一句话回答 |
|---|---|
| 为什么预算放插件？ | 只有 `agent/pre-step` 能在下一次模型调用前拦住；gateway 只看事后账单。 |
| token 为什么两段式？ | 预检挡输入必超；失败 attempt 立即停；成功 message 收尾后下一步停，避免切断已流式输出。 |
| 断线怎么不重复？ | 同 `clientMsgId` owner / attach；重试不 `run()`，只等同一个 outcome。 |
| 为什么先 resume？ | `session(id)` 只拿句柄；`resumeSession` 才回放历史。 |
| 工具为什么 fail-closed？ | 缺 approval 自动放行等于静默降权；拒绝才是可见故障。 |
| 为什么全局串行？ | 日账本不是实时预留，并发会基于同一快照超支。 |
| 为什么每轮扫描账本？ | 幂等自愈；pending 只补 200ms 未落盘窗口。 |
| 怎么证明？ | 真实 provider drill：预警、停止、超支 84、口令恢复、断流后 1 个 turn；加自动化测试。 |

未验证：compaction、失败 attempt / refusal、真实 approval、第二个 provider、时间预算 100%、gateway 重启窗口。

**关联翻阅本**：§06 一次请求流程；§05 Checkpoint；§02/04 上下文爆炸与压缩；§73–80 Coding Agent 与 Harness。

## 10. 记忆锚点

- 日志是真相。
- 预算在 loop 内。
- 权限 fail-closed。
- 重连认领同一 turn。
- 重启先 resume。
