# INTERVIEW-NOTES

> 只记自己验证过的；二手标「二手，未验证」。完整证据与 Q&A 见 [`M0-RETRO.md`](M0-RETRO.md)，这里只留坑和取舍。

## M0 骨架（2026-11-27）

### 坑

- **gateway 重启后同 session 不带上下文** → `session(id)` 只拿会话对象，不恢复历史；`resumeSession(id)` 才回放 → 持久化 id 先 resume，失败才新建 → 教训：拿到 session ≠ 恢复 session。
- **预算停止被报成 502** → gateway 先判 attempt failure，后判 `budgetStop`；预算取消的 turn 常同时带失败 attempt → 先判预算（429），失败放 `detail` → 教训：策略性停止优先于伴随错误。
- **断线重试差点跑出第二个 turn** → 服务端无幂等，重发就是新 turn → `clientMsgId` + `TurnRegistry` owner/attach → 教训：重连是认领同一个 turn，不是再发一次。
- **工具与 agent 的 workspace 不一致** → pnpm 在 `apps/gateway` 跑脚本，dsh cwd 是仓库根，`file_read` 相对路径解析错，模型改用 `pwsh` → 启动时统一 `MARVIS_WORKSPACE` 默认仓库根 → 教训：cwd 不是配置，多入口必须显式统一。

### 设计取舍

- **幂等窗口放内存，不建表**：M0 单进程，5 分钟 TTL 覆盖 CLI 重连；持久化只能识别跨重启，解决不了 attach 到已死进程，M0 不为它加表。
- **provider 走 pi-ai 的 OpenAI-compatible 路由**：OpenCode Go 暴露 `/v1` OpenAI 形状；换 provider 只改 profile，不改 gateway / 插件。
- **预算停止与 provider 错误分开**：`budget:*` 是本地策略结论；供应商 429 / refusal 不是预算。
- **日账本每轮扫日志 + pending 覆盖，不做进程内增量**：扫描幂等、崩溃自愈；代价是 O(当日事件数)，M0 单用户可接受。

### 面试怎么讲

- 30 秒版：M0 把 dsh 会话日志、预算插件、gateway、CLI 串成可恢复链路——turn 由 gateway 托管，预算在 agent loop 内用 `pre-step` + `agent.cancel` 强制执行，断线用 `clientMsgId` 认领同一 turn，重启用 `resumeSession` 恢复上下文。
- 追问预案与完整 Q&A 见 [`M0-RETRO.md`](M0-RETRO.md)。

### 关联翻阅本

- §06 一次请求流程：落到「请求 → turn → step → attempt」。
- §05 Checkpoint / §02、§04 上下文爆炸与压缩：compaction 真实触发未验证（NOT VERIFIED）。
- §73–80 Coding Agent 与 Harness：插件生命周期、工具注册、审批 fail-closed。

### 仍未验证

- 失败 attempt / refusal、compaction（M2）、真实 approval 服务（M3）、第二个 provider、时间预算 100%、gateway 重启 + 重试的重复窗口。
