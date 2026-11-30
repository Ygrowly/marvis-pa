---
type: learn-note
topic: Marvis M0→M1 请求链路
status: active
domain: 项目
created: 2026-11-27
updated: 2026-11-30
---

# Marvis M0→M1 · 学习正本

> 本模块唯一学习正本：图示、摸底、补讲、验收、复训都写在这里，不依赖其它文档。
> 范围：G0–G8；横向 X 贯穿各层。M0 与 M1（到 2026-11-30）合并。

## 1. 出口与目标地图

**出口**

能闭卷说清「一条 `chat.send` 从 CLI/Web 到 SSE `turn.end`」的全链路，并在每一层说出证据、取舍；能判一个故障归因到哪一层。

**30 秒版**

M0 把 dsh 会话日志、预算插件、gateway、CLI/Web 串成可恢复链路——turn 由 gateway 托管，预算在 loop 内用 `pre-step` + `cancel` 强制执行，断线用 `client_msg_id` 认领同一 turn，重启用 `resumeSession` 恢复上下文。

**目标地图**

| 层 | 目标 | 状态 | 验证日 |
|---|---|---|---|
| G0 | 工程与配置：monorepo / dsh profile / provider / env / workspace | 部分 | 2026-11-29（provider 切换口述；第二家未实测） |
| G1 | 协议与鉴权：HTTP / JSON-RPC / SSE / local vs password | 部分 | 2026-11-29（错误码；auth 代码已实现，本人未深挖） |
| G2 | turn 生命周期：幂等 / RunGate / resume-first / cancel | 已验 | 2026-11-29 |
| G3 | 事件与 SSE：derived events / ring / Last-Event-ID / resync | 已验 | 2026-11-29 |
| G4 | 预算：三档 / directive / 两段式 token | 已验 | 2026-11-29 |
| G5 | 工具权限：L1/L2/L3 / approval / fail-closed | 部分 | 2026-11-29（真实 approval 未验证） |
| G6 | 数据与恢复：JSONL / SQLite / resume / 重启 | 已验 | 2026-11-29 |
| G7 | 证据与边界：已验证 / 合成验证 / 未验证 | 部分 | 2026-11-29（B4 复训） |
| G8 | Web 客户端：登录 / 会话 / chat.send / EventSource / 渲染 | 未开始 | —（代码 + Testing Library 已实现，未学未验） |
| X | 横向：单写者/投影、错误码、口径、脱敏、证据纪律 | 部分 | 2026-11-29 |

**核心对象**

| 对象 | 一句话 | 记住 |
|---|---|---|
| turn | 一次用户输入 | 一个 turn 含多个 step |
| step | 一次模型请求准备单位 | 步数预算按 step；重试不加 |
| attempt | 一次实际模型调用 | token 按 attempt；重试也计费 |
| directive | gateway 写给插件的预算快照 | turn 开始读一次 |
| 日账本 | 当日所有 session 的计费 token | 扫描 + pending |
| TurnRegistry | `client_msg_id` 幂等窗口 | owner / attach；进程内 |
| RunGate | 全局 run 串行队列 | 同 session 第二个 409 |
| session JSONL | 事件真相 | 恢复 / 审计 / 记忆原料 |
| EventSource | Web 的 SSE 传输 | 自动带 Cookie / `Last-Event-ID` |
| `chat-state.ts` | Web 端纯状态归并 | history + events 按 seq 合并 |
| `packages/shared` | 客户端协议单一源 | 类型 / 错误码 / SSE 解析 |

**总验收（2026-11-29）**

- B1–B3 闭卷通过；B4 半会（证据表述不具体）；出口达成。
- 复训：D1 B2/B4；D3 预算 + SSE；D30 全链路。

## 2. 分层学习记录

### G0 工程与配置（部分）

**问题**

- G0-1 一次 CLI 调用经过哪些配置才到模型？
- G0-2 换 provider 为什么不动业务代码？

**断点**

- provider 切换只答「设计模式？」
- 把 pnpm cwd 当 dsh cwd

**补讲**

- provider 是 profile / env 配置，网关只依赖 `ChatHarness` 接口。
- 启动时统一 workspace / provider / `.env` 并 fail fast；cwd 问题往往到真实工具调用才暴露。

**证据**

- provider 切换口述通过。
- 第二家 provider 未实测（NOT RUN）。

**复训**

- D3 12-02 · D7 12-06。

### G1 协议与鉴权（部分）

**问题**

- G1-1 `chat.send` 在 HTTP/RPC 层会被哪些检查拒绝？错误码分别是什么？
- G1-2 `local` 与 `password` 模式的信任边界差在哪？
- G1-3 `password` 模式的 JWT 怎么签发、校验，`aud` 为什么分 web / cli？
- G1-4 CSRF 头与登录限流分别挡什么？

**断点**

- P2 错误码全不会。
- auth 细节未展开。

**补讲**

- RPC 错误码 `-32602 / 4000 / 4004 / 4090 / 4091`；只有 JSON 解析失败是 HTTP 400 + `-32700`，其余 RPC 错误 HTTP 200。
- 参数错误同步返回；provider / 预算 / 取消走 SSE。
- `local` 只允许 loopback。
- `password` 用 scrypt 存密码；HS256 JWT 分 `aud=web`（HttpOnly Cookie）与 `aud=cli`（Bearer）。
- Cookie 写请求要 `x-marvis-csrf: 1`；登录 5 次/分/IP、RPC 120 次/分/audience+IP 限流。
- CLI 与 Web 现在都走同一套 `/api/v1/rpc` + `/api/v1/events`。

**证据**

- 能复述错误码表。
- auth 代码已实现，但本人未实操 → 部分。

**追问**

- 浏览器登录怎么鉴权？→ scrypt 密码换 HS256 JWT：Web 走 HttpOnly Cookie（`aud=web`），CLI 走 Bearer（`aud=cli`）；Cookie 写请求带 `X-Marvis-CSRF: 1`。
- 401 / 429 / 4090 怎么分？→ 401 重新登录；429 按 `Retry-After` 退避（登录 5/分/IP、RPC 120/分/audience+IP）；4090 是同 session 还有 turn 在跑。

**复训**

- D7 12-06 错误码；auth 待展开。

### G2 turn 生命周期（已验）

**问题**

- G2-1 新会话 / 显式 session 两条路径分别怎么走？
- G2-2 同 `client_msg_id` 在「进行中 / 已结束 / 换 session」三种情况怎么处理？
- G2-3 取消运行中 / 排队中的 turn 分别发生什么？
- G2-4 为什么同 session 409、不同 session 排队？

**图：一条 `chat.send` 从 CLI/Web 到 `turn.end`**

```mermaid
sequenceDiagram
  autonumber
  participant C as CLI / Web
  participant G as gateway
  participant D as dsh + budget-guard
  participant J as JSONL
  participant S as SQLite
  C->>G: chat.send（JSON-RPC）
  G->>G: validate · 幂等 · 索引 · turns.start
  G-->>C: turn_id（已受理）
  G->>D: budget.prepare → session.run（后台）
  D->>J: 追加事件
  D-->>G: 事件通知
  G-->>C: SSE turn.start … turn.end
  G->>S: 目录投影
```

同步段只到「受理」，执行、记账、落盘都在后台段；`turn_id` 不是完成。

自检：`chat.send` 返回 `turn_id` 后 gateway 立刻被杀，重连时靠什么判断这一轮是否还在？

**图：turn 从受理到结束**

```mermaid
stateDiagram-v2
  state "已受理" as Accepted
  state "排队中" as Queued
  state "运行中" as Running
  state "已取消" as Cancelled
  state "已结束" as Done
  [*] --> Accepted: chat.send
  Accepted --> Queued: 不同 session 在跑
  Accepted --> Running: gate 空闲
  Queued --> Running: gate 释放
  Queued --> Cancelled: chat.cancel
  Running --> Cancelled: directive
  Running --> Done: turn.end
  Cancelled --> [*]
  Done --> [*]
```

边界：同 session 第二个 `chat.send` 不进排队，直接 4090；同 `client_msg_id` 不是新状态，是 attach 到已有 turn。

自检：排队中的 turn 被取消，会不会先抢到 gate 再退出？

**断点**

- P1 三列和顺序对，但漏 validate、resume-first、`turns.begin`、后台执行、索引/记账、gate 释放。
- P3 ②「先查权威状态」模糊，③「换 session 应执行」答反。
- P2 错误码全不会。

**补讲**

1. 同步段：validate → 幂等 → busy → 索引 → `turns.start` → 返回 `turn_id`。
2. 后台段：gate → `budget.prepare` → `session.run` → 事件 → record/index → `turn.end` → release。

边界：成功返回只代表受理；attach 不 run、不记账；同 session 409、不同 session 排队。

**证据**

- B1 全对（不查索引 / dsh mint id / run 后写索引 / gateway 发 `turn.end`）。
- B2 全对（B 排队、running cancel 走 directive、排队 cancel 不插队）。
- M0 真实 provider 断流后同 `client_msg_id` 只产生 1 个 turn。

**追问**

- 断线怎么不重复？→ 同 `client_msg_id` owner / attach；attach 不 run、不记账，只等同一个 outcome。
- 为什么全局串行？→ 日账本不是实时预留，并发会基于同一快照超支；M1 预算预留后放开。

**复训**

- D1 11-30 · D3 12-02 · D7 12-06 · D14 12-13 · D30 12-29。

### G3 事件与 SSE（已验）

**问题**

- G3-1 SSE 发的是 dsh 原始事件还是 derived 事件？为什么没有 token delta？
- G3-2 `Last-Event-ID` 命中 / 未命中分别发生什么？
- G3-3 ring / JSONL / history 三者的边界？

**图：`Last-Event-ID` 命中 / 未命中**

```mermaid
flowchart TD
  A["GET /api/v1/events<br/>带 Last-Event-ID"] --> B{"id 是 d: 且<br/>ring 命中?"}
  B -- 是 --> C["ready.mode=replay<br/>重放后续帧"]
  B -- 否 --> D["ready.mode=resync<br/>+ resync 事件"]
  D --> E["客户端 session.history"]
  E --> F["按 seq 合并去重"]
```

边界：ring 在 gateway 内存，重启即空；`g:` id 不是 dsh seq，不能拿来重放。

自检：ring 未命中时，为什么不直接补一个「最新状态」事件？

**断点**

- P4 只答「补最终状态」。
- 「淘汰就返回淘汰」没说出 `resync`。
- 「SSE 只是服务端响应」没说出 ring / 历史边界；追问 ① 把「客户端读 JSONL」说成「服务端读 JSONL 发 8」。

**补讲**

- ring 是每 session 500 帧内存循环缓冲；id 分 `d:`（dsh seq）和 `g:`（gateway 进程 epoch）。
- 命中重放下一帧；未命中 `ready{resync}` + `resync`，不重放任何旧帧。
- 客户端取历史、按 seq 合并、去重；EventSource 自动带 header，fetch 手动带。

**证据**

- 再确认全对（ring 有 7 → replay；没有 7 → resync + 不补 8）。
- B3 的 resync 原因答对（ring 在内存、重启为空）。

**追问**

- SSE 断线怎么补？→ 500 帧 ring 命中就重放；未命中发 `resync`，客户端去读 JSONL 历史，不伪造缺口。

**复训**

- D1 11-30 · D3 12-02 · D7 12-06 · D14 12-13 · D30 12-29。

### G4 预算（已验）

**问题**

- G4-1 三档预算分别管什么、何时停？
- G4-2 两段式 token 是哪两段？为什么成功 message 不立刻切？
- G4-3 gateway 算账与插件刹车的分工？

**三档预算**

| 预算 | 默认 | 停在哪 |
|---|---:|---|
| 单轮步数 | 8 step | `pre-step` 发现 `step > 8` |
| 单轮时间 | 10 min | 定时器到点立即 cancel |
| 每日 token | 300k/day | 输入必超 → 调用前停；失败 attempt 立即停；成功 message 收尾后下一步停 |

预警 80%：单轮第 7 步 / 第 8 分钟 / 每日 240k；只提示，不停止。

**断点**

- 三档说不出。
- 两段式说成「先算 prompt，再把后面的 token 相加」；「成功 message 要返回用户」这半句对。
- 把预算停止当 provider 错误。

**补讲**

- 8 step / 10 min / 300k token 每天。
- pre-step 只预检下一次输入；失败 attempt 实际超立即停；成功 message 标记收尾后下一步停；compaction 计账。
- gateway 算账 + 写 directive；budget-guard 在 loop 内刹车；有界超支最多是一通成功响应的输出。

**证据**

- 追问 ①–④ 全对（299,900 < 300k 会发；停点在下一步 pre-step，最后一步则正常结束；账本按实际 usage，不按投影；有界超支不是 bug）。
- 真实 provider 演练 429 + `turn/end=hook:budget:tokens` + used/limit：299k 为合成验证、1,084 为真实、超 84。

**追问**

- 为什么预算放插件？→ 只有 `agent/pre-step` 能在下一次模型调用前拦住；gateway 只看事后账单。
- token 为什么两段式？→ 预检挡输入必超；失败 attempt 立即停；成功 message 收尾后下一步停，避免切断已流式输出。

**复训**

- D1 11-30 · D3 12-02 · D7 12-06 · D14 12-13 · D30 12-29。

### G5 工具权限（部分）

**问题**

- G5-1 L1/L2/L3 各举一个工具，行为差异？
- G5-2 没有 approval 服务时为什么必须 fail-closed？

**三级权限**

| 级别 | 工具 | 行为 | 无 approval 服务 |
|---|---|---|---|
| L1 读 | `file_read` | 自动 + 审计 | 照常执行 |
| L2 写 | `memory_note` | 必须 approval | 拒绝，不写 |
| L3 外部 | `web_search` | 必须 approval | 拒绝，不联网 |

**断点**

- P7 ②「按默认值或降级」方向反了。
- 把重试当再发一次（归入 G2）。

**补讲**

- L1 自动 + 审计；L2/L3 必须 approval，只接受 `allowed-once`。
- 没有 approval 服务就 fail-closed；缺 approval 自动放行等于静默降权，拒绝才是可见故障。

**证据**

- 追问 ① 不写 `notes.jsonl` ✅；② decision 漏答（应为 `no-approval-service`）；③ 模型收到 `ToolPermissionError` ✅；④ 静默降权 ✅。
- 真实 provider：`file_read` + 审计、L2/L3 无审批 fail-closed。

**追问**

- 工具为什么 fail-closed？→ 缺 approval 自动放行等于静默降权；拒绝才是可见故障。

**复训**

- D1 11-30 · D3 12-02 · D7 12-06 · D14 12-13 · D30 12-29。

### G6 数据与恢复（已验）

**问题**

- G6-1 JSONL / SQLite / 内存各存什么？
- G6-2 gateway 重启后哪些丢、哪些能恢复？
- G6-3 `session.resume` / `session(id)` / `resumeSession` 的区别？

**重启后**

| 东西 | 重启后 | 原因 |
|---|---|---|
| 会话列表 | 在 | SQLite + 启动扫描 JSONL |
| 正文 | 在 | JSONL 真相 |
| 上下文 | 能恢复 | 首次 send 懒加载 `resumeSession` |
| 日账本 | 能重算 | 下次 `prepare` 重扫 JSONL |
| 幂等窗口 / turn 状态 / SSE ring / pending | 丢 | gateway 内存 |

**断点**

- JSONL 真相 / SQLite 元数据对。
- 重启丢哪些内存态说不出。
- `session.resume` vs `session(id)` 不知道；把 `session(id)` 当恢复。

**补讲**

- JSONL 是仅追加真相；SQLite `gateway_sessions` 是目录投影；内存 `TurnRegistry` / `RunGate` / SSE ring / pending 重启全丢。
- `session.resume` 只查索引；`session(id)` 只拿句柄；`resumeSession` 才回放历史。
- 重启后启动扫描重建索引；首次 send 懒加载 resume；`prepare` 重扫 JSONL。

**证据**

- 追问 ①–④ 全对；B3 重启链路答对。
- 主动指出「重启后同 `client_msg_id` 可能重复副作用」——正确，指出内存幂等窗口的边界。
- 真实 provider：mid-turn kill → resume 答出口令。

**追问**

- 为什么先 resume？→ `session(id)` 只拿句柄；`resumeSession` 才回放历史。
- 重启丢了什么？→ 幂等窗口、turn 状态、gate/SSE ring 等内存态；正文、索引、上下文可恢复。

**复训**

- D1 11-30 · D3 12-02 · D7 12-06 · D14 12-13 · D30 12-29。

### G7 证据与边界（部分）

**问题**

- G7-1 「已验证 / 合成验证 / 未验证 / 跑过」怎么分？
- G7-2 面试怎么证明预算有效？

**断点**

- 证据例子没答。
- B4 把「gateway」说得太笼统。

**补讲**

- 证据分真实 provider / 合成验证 / 单测 / 未验证。
- 预算证据要落到 429 + `turn/end=hook:budget:tokens` + used/limit，而不是只说「gateway 拦住了」。

**证据**

- B4 三类证据方向对，但未落到 429 + 84 token；列 D1 复训。

**追问**

- 怎么证明预算有效？→ 真实 provider 演练 429 + `turn/end=hook:budget:tokens` + used/limit；说清 299k 合成、1,084 真实、超 84。
- 怎么证明断线不重复？→ 真实 provider 断流后同 `client_msg_id` 只产生 1 个 turn；加自动化测试。

**复训**

- D1 11-30 · D14 12-13 · D30 12-29。

### G8 Web 客户端（未开始）

**问题**

- G8-1 浏览器从登录到能发消息，经过哪些端点与本地状态？
- G8-2 Web 怎么保证断流不重复、不丢消息？
- G8-3 401 / 429 / 4090 / `resync` 分别怎么处理？

**图：浏览器从登录到渲染一条消息**

```mermaid
flowchart TD
  A[LoginScreen] -->|POST /auth/login| B{"Set-Cookie?"}
  B -- 否 --> A
  B -- 是 --> C[useChatSession]
  C -->|session.list| D[Sidebar]
  C -->|chat.send| E[gateway]
  E -->|EventSource /events| F{"ready.mode"}
  F -- resync --> G[session.history 合并]
  F -- live/replay --> H[chat-state 渲染]
```

边界：`EventSource` 自动带 Cookie 和 `Last-Event-ID`；CLI 用 `fetch` 流，需手动带 Bearer。401 统一回登录页，见 `api.ts` 的 `UnauthorizedError`。

自检：登录 Cookie 过期（401）和 SSE 缺口（resync）分别触发哪条恢复路径？

**实现事实（2026-11-30）**

- `apps/web` 已落地登录 / 会话 / 聊天 / SSE（M1-3）。
- 11-30 用 jsdom + Testing Library 覆盖登录 / 会话 / 发送 / 取消 / resync。
- `packages/shared` 统一协议、错误码与 SSE 解析。
- M0 旧 `/api/v1/chat*` 路由已删除。

**学习状态**

- 未摸底、未验收。

**追问**

- Web 断流怎么补？→ `EventSource` 自动带 `Last-Event-ID`；`ready.mode=resync` + `resync` 时用 `session.history` 按 seq 合并。

**复训**

- 待排。

### X 横向（部分）

**问题**

- X-1 单写者与投影：为什么正文不进 SQLite？
- X-2 错误码语义：同步错误 vs SSE 异步错误。
- X-3 口径：token / 步数 / 时间 / 成本怎么算？

**已知**

- gateway 是唯一写者，CLI / Web 只发请求。
- JSONL 是正文真相，SQLite 只做目录投影。
- 只有 JSON 解析失败是 HTTP 400 + `-32700`，其余 RPC 错误 HTTP 200；参数错误同步返回，provider / 预算 / 取消走 SSE。
- token 按 attempt 实际 usage，步数按 step，时间按 turn；成本口径未验证。

**状态**

- 部分。

### M0 真实 provider 演练（2026-11-27）

**断点**

- 把 `session(id)` 当恢复。
- 把预算停止当 provider 错误。
- 把重试当再发一次。
- 把 pnpm cwd 当 dsh cwd。

**证据**

- 真实 provider（opencode-go / `deepseek-v4.1-flash`）下预算预警与停止。
- mid-turn kill → resume 答出口令。
- 断流后同 id 只 1 个 turn。
- `file_read` + 审计；L2/L3 无审批 fail-closed。

**复训**

- 已并入 2026-11-29 的 G2/G4/G5/G6 复训。

## 3. 复训与待办

### 复训

| 日期 | 内容 | 状态 |
|---|---|---|
| D1 2026-11-30 | B2 取消/并发 + B4 证据 | 待复训 |
| D3 2026-12-02 | G4 预算两段式 + G3 `resync` | 待复训 |
| D7 2026-12-06 | G5 fail-closed + G1 错误码 | 待复训 |
| D14 2026-12-13 | 全链路抽题 | 待复训 |
| D30 2026-12-29 | 全链路 + 迁移场景 | 待复训 |

### 待展开

| 问题 | 归属层 | 状态 |
|---|---|---|
| 第二个 provider 实测 | G0 | 未验证 |
| auth `password` 模式 / JWT / CSRF 实操 | G1 | 代码已实现，本人未实操 |
| 真实 approval 的 `allowed-once` / 拒绝 / 取消 | G5 | 未验证 |
| 10 分钟时间预算 100% 停止 | G4 | 未验证 |
| `compaction/summary` 计账 | G4 | M2 未验证 |
| Web 登录 → 会话 → SSE → 渲染 | G8 | 代码 + Testing Library 已实现；未学、未验 |
| Docker / 可观测 / 备份 / M1 验收 | M1 | 未实现；CI 已配置并在 m0/skeleton 首跑通过 |
| 多会话并发 / 同会话 steer | G2 / M1+ | 已记项目记忆，未实现 |

### 待核对正本

发现事实冲突先记这里，等确认后再改。

（空）

## 4. 翻阅本与重造

**翻阅本**

- M0：§06 一次请求流程；§05 Checkpoint；§02/04 上下文爆炸与压缩；§18–21 会话与界面；§73–80 Coding Agent 与 Harness。
- M1：§48–54 模型路由/成本/可观测；§81–88 生产化平台与交付。

**如果重造**

- 先定 turn / step / attempt 与事件日志读取，再写路由；否则恢复和预算都要返工。
- 启动时统一 workspace / provider / `.env` 并 fail fast；cwd 问题往往到真实工具调用才暴露。
- 幂等窗口持久化（`client_msg_id → turn_id/status`），并定义未完成 turn 的恢复语义。
- 预算预留 / 原子扣减后再放开并发；SSE 补一个 history RPC，别让客户端直接读 JSONL。
- 第二个客户端出现前先把协议与错误码抽到 `packages/shared`；这个项目是 Web 落地后才补（`adb5008` → `6abb333`），返工了导入路径。CLI 的 `fetch` 流与 Web 的 `EventSource` 是两套传输，解析逻辑应共用。
