# gateway / cli / web / infra（入口与部署）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.4（2026-11-27，补 M0 请求链路、TurnRegistry、RunGate 机制）。决定：本地优先、云就绪；v1 入口 CLI + Web；gateway 用 Hono 薄 BFF，不用开源网关产品当底座。改动纪律：schema / 状态机级改动在本文留痕。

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
- JSON-RPC 方法：`session.create/list/resume/archive`、`chat.send/cancel`；coach 方法按模块挂载；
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
- DB 通过 repository 隔离：本地 SQLite / 云 Turso；M0 storage spike 定，不在 gateway 写死。
- 不引入 Redis / 消息队列 / 微服务 / K8s；单用户负载不需要。

## 3. 接口

### 3.1 JSON-RPC

- 统一 `POST /api/v1/rpc`，envelope：`{jsonrpc:"2.0", id, method, params}`。
- 错误：`-32700 parse` / `-32600 invalid request` / `-32601 method not found` / `-32602 invalid params` / 应用错误 `4xxx`。
- `params` 用 Zod schema 校验；类型放 `packages/shared`，CLI/Web 共用。
- `chat.send` 带 `client_msg_id`；同一 id 重试不重复起 turn（幂等）。
- `chat.send` 参数含 `text` / `client_msg_id` / `session_id?` / `extra_budget?`；`extra_budget` 的语义与校验见 [`budget-guard.md`](budget-guard.md)，gateway 只做透传与硬上限校验。
- `chat.send` 返回 `{turn_id}`，正文走 SSE；不把长 turn 挂在单个 HTTP 请求上。
- v1 方法：`session.create` / `session.list` / `session.resume` / `session.archive`、`chat.send` / `chat.cancel`；coach 方法（`plan.get` / `review.get` / `memory.search` / `issue.list`）随模块上线挂载。
- 方法名稳定；破坏性改动走 `/api/v2`。

### 3.2 SSE

- `GET /api/v1/events?session_id=...`；Web 用 Cookie，CLI 用 Bearer + `fetch` 流。
- 事件：`turn.start` / `message.delta` / `message.done` / `tool.call` / `tool.result` / `turn.end` / `budget.warning` / `budget.exceeded` / `error` / `push` / `heartbeat`。
- 预算事件字段见 [`budget-guard.md`](budget-guard.md) §4；gateway 只负责发，不解释策略。
- `id` = dsh 事件 id；支持 `Last-Event-ID` 从 dsh 日志重放；缺口发 `resync`，客户端重取会话。
- 心跳 15s；`retry: 3000`；代理关 buffering（Caddy `flush_interval -1`），`X-Accel-Buffering: no`。
- 一个客户端一个 SSE；同会话多客户端广播；连接断开不取消 turn（turn 由 gateway 托管）。
- 事件只带摘要 / 引用；正文在 dsh 事件日志，SSE 不复制全量历史。

### 3.3 REST / 静态

- `GET /api/v1/health`：`{status, version, db, dsh, last_event_at}`；不泄露内部路径 / 密钥。
- `GET /api/v1/usage?range=7d`：请求数 / tokens / 成本；admin only。
- `POST /api/v1/auth/login` / `logout`；`GET /api/v1/auth/me`。
- `GET /` 静态 Web；`/assets/*` 长缓存；`index.html` no-cache；未知路径 fallback `index.html`（`/api/*` 除外）。

### 3.4 M0 实现：gateway 在一轮请求里的作用

v1 的 `chat.send` / `turn_id` / 独立 SSE 通道尚未实现；M0 两个路由直接托管一次 run，职责在 M1 不变。

| 路由 | 形态 |
|---|---|
| `POST /api/v1/chat` | JSON `{sessionId, finalResponse, finishReason}`；预警附 `warning` |
| `POST /api/v1/chat/stream` | SSE `session` / `notification` / `budget.warning` / `budget.exceeded` / `done` / `error` |
| 请求体 | `{text, sessionId?, clientMsgId?, extraBudget?}`；`text` 非空；`sessionId` 限 `[A-Za-z0-9._-]{1,200}`，`clientMsgId` 限 `[A-Za-z0-9._:-]{1,200}` |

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
CLI                gateway                              dsh / budget-guard
 │ POST /chat        │                                      │
 ├──────────────────>│ 1 validate                           │
 │                   │ 2 clientMsgId hit? ──yes──> attach ──┼──> wait same outcome
 │                   │ 3 session busy? ──yes──> 409         │
 │                   │ 4 session(id): resume-first          │
 │                   │ 5 gate.enter: mark busy, queue       │
 │                   │ 6 turns.begin(clientMsgId)           │
 │                   │ 7 await lock → budget.prepare        │
 │                   │      scan logs + pending             │
 │                   │      write directive ───────────────>│ turn/start: read once
 │                   │ 8 session.run ──────────────────────>│ loop: pre-step check
 │                   │<──────────────── session events ─────┤ stop → turn/end hook:budget:*
 │                   │ 9 record(events) → pending           │
 │                   │    turn/end → 429 / 502 / 200        │
 │<── SSE/JSON ──────┤ 10 finally: settle, clear, release   │
```

**RunGate**

```text
A: [lock]──run──────────[release]
B:        queue─────────[lock]──run──[release]
same session, second request → 409 session_busy（不排队）
```

日账本不是实时预留；并发 run 会基于同一快照判断 → 合计超支。M0 全局串行，吞吐 1；M1 预算预留后放开。

**TurnRegistry**

`Map<clientMsgId, Entry>`；Entry = `{sessionId, outcome: Promise, settledAt}`。

| 情况 | 行为 |
|---|---|
| 首个 id | `begin()` 建 owner，执行 run |
| 同 id 重试（进行中） | attach，等同一个 outcome，不 run / 不记账 |
| 同 id 重试（已结束） | 立即返回 outcome；流式只补 `session` + 终态帧 |
| 同 id 换 sessionId | 409 `client_msg_in_use` |
| 无 clientMsgId | 不去重 |
| gateway 重启 | 窗口丢失，同 id 当新 turn |

- settle 只生效一次；`finally` 兜底，防 promise 悬挂；结束后保留 5 分钟，`get` / `begin` 时清理。
- 流式 attach 不重放中间事件：只补 `session` + `done` / `budget.exceeded` + `error` / `error`。
- CLI 只在收到 `session` 帧后重试（最多 3 次，同 id / 同 sessionId）；无法区分重启，属已知限制。

**预算 / provider / workspace**

- 预算：gateway 算账 + 写 directive + 映射停止；插件 loop 内执行。字段与时序见 [`budget-guard.md`](budget-guard.md) §4 / §5。
- 预算停止优先：`budget:*` + attempt 失败 → 429，失败进 `detail`。
- provider：默认 `opencode-go`（pi-ai / OpenAI-compatible）→ `deepseek-v4.1-flash`；`MARVIS_PROVIDER` / `MARVIS_MODEL` 可覆盖。
- 启动：读仓库根 `.env`；`MARVIS_WORKSPACE` 默认仓库根。
- 证据：[`M0-RETRO.md`](../M0-RETRO.md)；工具权限：[`tools.md`](tools.md)。

## 4. 认证与安全

- **模式**：`AUTH_MODE=local`（只绑 `127.0.0.1`，无登录）| `password`（远程 / 云）。
- 安全阀：`local` 模式检测到非 loopback `HOST` → 拒绝启动，防误暴露。
- 密码：Node 内置 `scrypt`（无原生依赖）或 argon2；只存 `AUTH_PASSWORD_HASH`；不存明文。
- Web：登录成功发 JWT（HS256，`aud=web`，30 天），`HttpOnly; SameSite=Strict; Secure`（远程）；登出清 Cookie；轮换 `AUTH_SECRET` 即全端失效。
- CLI：`marvis login` 取 JWT（`aud=cli`），存 `~/.config/marvis/config.json`（0600）；`marvis logout` 删除。
- CSRF：Cookie 认证的写请求要求 `X-Marvis-CSRF: 1` + SameSite；CLI Bearer 不需要。
- CORS：生产同源；开发用 Vite proxy；不开 `*`。
- 限流：登录 5 次/分/IP；RPC 120 次/分/会话；内存计数，429；不引入 Redis。
- 请求体上限 1MB；只收 JSON；SSE 不收 body。
- 响应头：CSP、HSTS（远程）、`X-Content-Type-Options`、`Referrer-Policy`、`frame-ancestors 'none'`。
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

约束：
- 两张都是**投影**，dsh 事件日志是真相；可从日志重建。
- `gateway_sessions` 只存标题 / 归档状态等用户元数据；不复制正文；dsh 日志缺失 → `archived`。
- `usage_daily` 按日从 dsh usage 事件重算（先删后写），不做增量累计假设；未知成本写 `NULL`。
- 会话删除 = `archived`，不物理删 dsh 日志；物理清理走单独导出 / 清理命令。
- 认证不建表：JWT + 环境变量；单用户不需要用户表 / 角色表。
- `gateway_sessions` 加 `(status, last_event_at)` 索引；`usage_daily` 按 `day` 查询。
- 不存 SSE 历史；重放来自 dsh 日志。

## 6. CLI / Web

### 6.1 CLI

- 薄客户端：不内嵌 coach / 记忆 / 调度逻辑；全部走 gateway。
- 命令：`marvis login` / `logout` / `chat` / `today` / `dump` / `review` / `memory search` / `config`。
- 本地模式：默认 `http://127.0.0.1:3000`；远程 `--url https://...` 或配置。
- 流式：`fetch` 读 SSE；断线重连；Ctrl-C 取消本地渲染，不误杀 turn（`chat.cancel` 显式调用）。
- 输出：纯文本 / Markdown；不搞 TUI 重框架；`commander` + `@clack/prompts` 够用。
- Token 文件权限 0600；不把 token 写进 shell history / 日志。

### 6.2 Web

- React + Vite + TS SPA；`apps/web`；构建产物由 gateway 托管。
- v1 页面：登录（远程）/ 聊天 / 今日计划 / 晚三对照 / 周检入口 / 设置；dashboard / 掌握度 / issue 随模块补。
- SSE 用 `EventSource`（Cookie 同源）；断线重连；发送用 JSON-RPC。
- 状态：先用 React Query / SWR 级缓存；不引 Redux；共享类型来自 `packages/shared`。
- PWA：M1.5 加 manifest + service worker；Web Push v1.x。
- 不在 Web 里做业务规则；按钮只是调用 gateway 方法。

## 7. 部署：本地优先，云就绪

### 7.1 本地（v1 主）

- 开发：`pnpm dev`（gateway + Vite）；`AUTH_MODE=local`；SQLite `data/marvis.db`；dsh 日志 `data/sessions/`。
- 生产：`docker compose up -d`；`app` 容器 + 可选 `caddy`；数据卷 `E:\marvis-data:/data`（Windows）。
- 访问：`http://127.0.0.1:3000`；手机 / 另一台机器用 Tailscale；不映射公网端口。
- 备份：每日 `VACUUM INTO` SQLite + tar `sessions/` + 配置（不含密钥）→ 数据目录的 `backups/`（开发 `data/backups/`，Docker `E:\marvis-data\backups`）；保留 7 日 + 4 周。
- 恢复：`scripts/restore.sh`；每季度演练一次；备份文件含个人信息，放本地 E 盘 / 加密盘。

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
| `HOST` / `PORT` | 默认 `127.0.0.1:3000`；远程才 `0.0.0.0` |
| `MARVIS_DATA_DIR` | 数据目录；容器内 `/data`，本机 `E:\marvis-data` |
| `AUTH_MODE` | `local` / `password` |
| `AUTH_SECRET` | JWT 签名密钥，32+ 字节 |
| `AUTH_PASSWORD_HASH` | scrypt / argon2 哈希；不存明文 |
| `DATABASE_URL` | SQLite 文件或 Turso URL |
| `DATABASE_AUTH_TOKEN` | Turso token；本地空 |
| `PUBLIC_BASE_URL` | 远程 Web / Cookie / 链接用 |
| `LOG_LEVEL` | pino level |
| `MODEL_PROVIDER_*` | dsh 模型配置；不进代码 |

## 8. 观测、备份、故障

- 日志：pino JSON；`request_id`、method、status、duration、session_id、tokens、cost；不记正文 / 密钥。
- 健康：`/api/v1/health` 只返回 ok / 版本 / DB / dsh / last_event；云上限制来源。
- 用量：`usage_daily` + `/api/v1/usage`；未知成本 `NULL`，不估。
- 错误：结构化错误码 + request_id；5xx 记 stack 到日志，不回客户端。
- 故障：
  - dsh 崩溃：gateway 捕获，SSE 发 `error` 并关闭；日志在，重启恢复；客户端重连。
  - SSE 断：心跳 + `Last-Event-ID` 重放；缺口 `resync`。
  - SQLite 锁：WAL + `busy_timeout`；单写者；长事务拆小。
  - 备份失败：日志 + 次日重试；连续失败在 `/health` 标 degraded。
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

- 2026-11-27：v0.4，补 M0 机制说明：gateway 职责、一轮调用顺序、RunGate 全局串行与同 session 409、TurnRegistry 的 owner / attach / settle / TTL / 重启边界；实测证据移到 [`M0-RETRO.md`](../M0-RETRO.md)。
- 2026-11-27：M0 当前实现入档：`/api/v1/chat` + `/chat/stream` 的 `clientMsgId` 幂等（TurnRegistry，owner / attach，5 分钟窗口，409 `client_msg_in_use`）、`sessionId` 先 resume 后新建、opencode-go（pi-ai，OpenAI-compatible）provider 配置、预算停止优先于 attempt 失败（`detail` 字段）；明确 gateway 重启会丢幂等窗口。
- 2026-11-25：gateway / cli / web / infra 对齐。决定：本地优先、云就绪；v1 入口 CLI + Web；Hono 薄 BFF；SSE + JSON-RPC；单用户 auth（local / password）；2 张投影表；Docker + Caddy；不用开源网关产品（Kong / LiteLLM / Open WebUI / Keycloak）；IM / 移动端延后。
- 2026-11-25：profile-serve 边界对齐（v1.x）：本地 stdio MCP 先行、`sensitive` 不返回、scope token、4 个只读 tool；备份路径统一为数据目录下 `backups/`。
- 2026-11-25：并入 profile-serve（v1.x 只读开放）；删除独立 `modules/profile-serve.md`。
- 2026-11-25：接口补 `chat.send` 的 `session_id` / `extra_budget` 与 SSE `budget.warning` / `budget.exceeded`；预算语义与字段见 [`budget-guard.md`](budget-guard.md)。
