# M0 复盘 · 骨架

> 2026-11-27。证据来自真实 provider（opencode-go / `deepseek-v4.1-flash`）本机运行；合成账本单独标注。`pnpm typecheck` / `lint` / `test` 通过（154 tests / 12 files）。

## 结论

M0 可收口：①③⑤完整，②部分（只实测 opencode-go，未切换第二个 provider），④安装已验证、卸载本次未重跑。目标不是功能，是地基形状：**日志是真相、预算在 loop 内、权限 fail-closed、重连认领同一 turn、重启能恢复**。

## 闭环卡

### 1 · 预算守卫

**证据**：真实模型 `budget.warning` steps 7/8（0.875）→ `budget.exceeded` 8/8，`turn/end = hook:budget:steps`，本轮 14,304 tokens；合成 300k 账本后，token 预检在 provider 调用前停；299k + 真实 message 1,084 = 300,084，当前 step 收尾、下一步停（超支 84）。

**STAR**：Agent 工具循环会多次调用模型（S）→ 不改 dsh 内核做三档预算（T）→ 插件挂 `agent/pre-step`，`agent.cancel` + reject，gateway 写 directive / 日账本（A）→ 真实模型下三条停止路径都落成结构化 `turn/end` 与 429（R）。

**观察**：Agent 的差异化正在从「模型多聪明」转向「失控时能不能刹车」；预算、权限、恢复是基础设施，不是 prompt。

### 2 · 断线重连

**证据**：TCP 代理 3 秒断开首个连接；CLI 打印 `reconnecting (1/3)`，同 `clientMsgId` attach；会话仍只有 1 个 `turn/start`、1 个 `assistant/message`，usage 2,602，exit 0。缺 key 的失败 turn 也验证过：同 id 重试日志 14 → 14，换 id 才 14 → 19。

**STAR**：SSE 会断，重发会重复执行（S）→ 断线恢复且服务端最多执行一次（T）→ 客户端稳定 `clientMsgId`，gateway `TurnRegistry` 做 owner / attach，owner 断开后 turn 继续跑（A）→ 真实断流下只产生一个 turn（R）。

**观察**：Agent 请求不是无状态 HTTP，而是长事务；`clientMsgId` 是 Agent 时代的 request id，会话日志 + turn registry 是最小事务日志。

### 3 · 工具权限

**证据**：真实模型 L1 `file_read` 成功并落 `allowed` 审计；L2 `memory_note` / L3 `web_search` 被拒并落 `no-approval-service`，notes 未创建、搜索未出网。演练还暴露 workspace 不一致：pnpm 在 `apps/gateway` 跑脚本，dsh cwd 是仓库根，`file_read` 相对路径解析错，模型改用 `pwsh`；已统一 `MARVIS_WORKSPACE`。

**STAR**：工具分读 / 写 / 出本机（S）→ 权限落到 runtime，缺失审批不能静默降权（T）→ `defineTool` + `ToolPolicy.authorize` + `ctx.get('approval')`，缺失即抛错（A）→ 真实模型下 L1 放行、L2/L3 fail-closed（R）。

**观察**：「模型会听话」不是安全边界；fail-closed 把缺失依赖变成可见故障，审计流是后续合规的基础。

### 4 · 崩溃恢复

**证据**：turn 中途 kill gateway；重启 `resumeSession` 恢复历史，dsh 先补 `turn/end {kind:"interrupted"}`，模型回答出上一轮口令 `PURPLE-RHINO-WEDNESDAY`。

**STAR**：进程会崩（S）→ 崩溃后恢复上下文且不重复执行（T）→ JSONL 事件日志做真相，持久化 id 先 resume、失败才新建（A）→ 口令回忆成功（R）。

**观察**：Event sourcing 在 Agent 里不是架构炫技，是用户体验；日志同时是记忆、审计、恢复点和记忆提取的原料。

## 证据表

| 项 | 证据 | 状态 |
|---|---|---|
| 真实对话 / usage | 首轮 1,090 tokens 入账 | 已验证 |
| step 停止 | 8/8，`hook:budget:steps` | 已验证 |
| token 预检 | provider 前停，无 `step/start` | 已验证 |
| message 超限 | 300,084 / 300,000，超支 84 | 已验证 |
| L1/L2/L3 | 成功 + 两次 fail-closed | 已验证 |
| kill → resume | 口令回忆成功 | 已验证 |
| CLI 重连 | 1 turn，2,602 tokens，exit 0 | 已验证 |
| 第二个 provider | 未配置 / 未切换 | NOT RUN |
| compaction | 真实触发未复现（M2） | NOT VERIFIED |
| 失败 attempt / 时间预算 | refusal 未复现；10 分钟未演练 | NOT RUN |

## 面试问答（5 问）

**Q1 为什么预算放 dsh 插件，不放 gateway？**
工具循环在 dsh 内，只有 `agent/pre-step` 能在下一次模型调用前拦住；gateway 看的是事后账单。追问：prompt 约束？模型可以忽略，预算必须是代码。

**Q2 token 预算为什么两段式？**
预检只挡「下一请求输入必超」；失败 attempt 立即停；成功 message 让当前 step 收尾、下一步停。代价是有界超支（本次 84），好处是不切断已流式输出的回答。

**Q3 断线重连怎么保证不重复执行？**
稳定 `clientMsgId` + owner/attach；重试不再 `run()`，流式只补 `session` + 终态帧。追问：gateway 重启？进程内窗口会丢，同 id 可能变新 turn，已知限制，下一步持久化。

**Q4 为什么先 resume？**
`session(id)` 不恢复历史，`resumeSession(id)` 才会；直接 `session(id).run()` 会得到无上下文会话。追问：resume 失败？只有历史缺失才 fallback，其它错误 M1 要区分。

**Q5 你怎么证明它能用？**
真实 provider 下做可复现 drill：warning 7/8、stop 8/8、token 超支 84、口令回忆、断流后仍 1 个 turn；再加 154 个测试。未验证项主动列出。

## 未验证 / 下一步

- 未验证：compaction（M2）、失败 attempt / refusal、真实 approval 服务（M3）、第二个 provider、时间预算 100%、gateway 重启 + 重试的重复窗口。
- 下一步：持久化 turn registry / 幂等窗口；启动时校验 workspace / provider / profile；接 approval 服务；M1 会话索引 / Web / auth / Docker / CI。
- 把本次 drill 固化成可选的回归脚本，防止 M1 改坏地基。
