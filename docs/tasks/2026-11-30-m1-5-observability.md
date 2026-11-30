# TASK-2026-11-30 M1-5 基础可观测：请求日志 + 用量统计

## 目标

gateway 每次 HTTP 请求输出一行结构化 JSON 日志（可追踪 request_id），并把 dsh 事件日志里的 token 用量按本地日重算进 `usage_daily`，通过 `GET /api/v1/usage?days=N` 查询。

## 非目标

- 不接 Prometheus / Grafana / Sentry / OTel / Langfuse（M4 再评估）。
- 不做成本估算：没有可信价格来源，`cost_usd` 保持 `NULL`。
- 不做日志轮转 / 文件落盘：pino 写 stdout，由 Docker / 宿主接管。
- 不做 `/health` 的 dsh 主动探测；现有 db 检查保留。
- 不做 CLI `usage` 命令、Web 用量页。

## 已确认的设计选择（2026-11-30）

| 决策 | 选择 | 理由 |
|---|---|---|
| 日志实现 | `pino`（生产依赖） | 文档已定 pino JSON；成熟、低开销、支持 redact；替代方案是自写 ~40 行 JSON lines，功能与维护都更差 |
| 成本口径 | tokens only：`cost_usd` 恒 `NULL` | 无 provider 价格来源；不猜、不写 0 |
| 用量重算时机 | 每次 `GET /api/v1/usage` 从 dsh 日志全量重算窗口内数据，先删后写 | 日志是真相，重启 / 漏事件自愈；本地日志规模小 |
| `requests` 口径 | 一条带 usage 的计费事件（`assistant/message` / `assistant/attempt` / `compaction/summary`）= 1 次 | 与预算账本同一事件集合，口径一致 |
| `input_tokens` 口径 | `inputTokens + cacheReadTokens + cacheWriteTokens` | 表只有两列；cache 属于 prompt 侧，归入 input，保持与预算 billedTokens 一致 |
| request_id | 优先复用安全的 `x-request-id`，否则生成 UUID；响应回写同名 header | 跨日志 / 错误 / 客户端排查可关联 |
| `day` 边界 | 进程时区；本地开发用系统时区，容器由 compose 注入 `TZ`（默认 `Asia/Shanghai`） | 日志时间戳是 UTC ms，但产品按用户本地日看用量；显式固定容器时区，避免容器 UTC 与宿主错 8 小时 |
| 测试默认级别 | `NODE_ENV=test` 时默认 `silent`，可用 `LOG_LEVEL` 覆盖 | 避免测试刷屏，同时允许显式捕获 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | 每个请求一行 JSON 日志 | must | 请求 `/api/v1/health` → 日志含 `request_id` / `method` / `path` / `status` / `duration_ms` | 单测 + 实跑 |
| R2 | 日志不泄露敏感字段 | must | 构造四层嵌套的 authorization / password / token / cookie 与带 `config.headers.authorization` 的错误对象 → 密钥输出为 `[redacted]`，`err.config` / `err.request` 不输出；请求日志不记正文 / header | 单测 |
| R3 | 5xx 有 request_id 且不返回 stack | must | 触发内部错误 → 响应 `{error:"internal_error", request_id}`，日志有 stack | 单测 |
| R4 | `usage_daily` 按日重算 | must | 构造跨两天的 JSONL → 扫描后按本地日拆分 requests / input / output | 单测 |
| R5 | `/api/v1/usage` 可查询 | must | 登录后 `GET /api/v1/usage?days=7` → 返回窗口内每日数据 + totals；`cost_usd` 为 `null`；未登录 401 | 单测 + 实跑 |
| R6 | 全量验证不回退 | must | `pnpm verify:full` → exit 0；37 files / 324 tests | 命令输出 |

## 不变量 / 边界

- 日志只写元数据：不记请求正文、响应正文、header、密钥、密码、token。
- `usage_daily` 是投影：dsh 事件日志是真相；先删后写，不做增量累计。
- 未知用量事件不估 token；turn 时由预算账本记 `usageMissing` 日志，usage 扫描跳过、不重复记。
- 只有 gateway 进程写 `usage_daily`；扫描异步读取，避免长目录阻塞 SSE 心跳。
- 不改变现有 JSON-RPC / SSE / auth 行为；`/api/v1/usage` 走既有鉴权与 CSRF 规则（GET 无 CSRF）。

## 切片

| # | 切片 | 可独立验收的行为 | commit |
|---|---|---|---|
| 1 | 任务卡 | 决策与验收口径有出处 | 本分支 |
| 2 | `logger.ts` + pino 依赖 | 日志级别 / redact / 测试静默 | 本分支 |
| 3 | 请求日志 + `onError` | R1–R3 单测 | 本分支 |
| 4 | `usage.ts` 扫描 + 仓储方法 | R4 单测 | 本分支 |
| 5 | `/api/v1/usage` 路由 | R5 单测 + 实跑 | 本分支 |
| 6 | 文档 + 全量验证 | R6 | 本分支 |

## 关键路径 / 人工过手

- 不涉及记忆、掌握度、coach、调度、评测；属于 gateway 基础设施。
- 主人需过目：日志字段与 redact 清单、`usage_daily` 重算语义。

## 已知风险

| 风险 | 对策 |
|---|---|
| pino 增加依赖树 | 只加 `pino`，不加 `pino-pretty`；本地看日志用 `jq` / `docker logs` |
| GET 触发重算有副作用 | 投影可从日志重建；窗口外旧行删除符合「投影」语义；响应只读 |
| 大日志目录扫描慢 | 异步扫描不阻塞 SSE；按窗口过滤 `time`，后续需要再上索引 |
| 测试日志刷屏 | `NODE_ENV=test` 默认 `silent` |

## 证据（2026-11-30）

```text
# 单测（新增 14 例：logger 5 / usage 3 / session-store 1 / app 5）
pnpm test → 37 files / 324 tests 全过

# 全量（review 修复后复跑）
pnpm verify:full → PASS（typecheck / lint / 324 tests / build / smoke）

# 临时 gateway 实跑（127.0.0.1:8892，临时 DB，只读 DSH_HOME=data/dsh；review 修复后复跑）
health → {"ok":true,...,"db":"ok"}
GET /api/v1/usage?days=30（header x-request-id: obs-e2e-1）→ 200（14ms，异步扫描）
  x-request-id 回写: obs-e2e-1
  days: 2
  totals: {"requests":13,"input_tokens":21704,"output_tokens":1334,"cost_usd":null}
  first:  {"day":"2026-11-27","requests":9,"input_tokens":14635,"output_tokens":759,"cost_usd":null}
GET /api/v1/usage?days=0 → 400 {"error":"invalid_request"}
（修复前后 totals / first 完全一致，说明 totalTokens 对齐未改变真实数据口径）

# 日志（逐行 JSON）
{"request_id":"obs-e2e-1","method":"GET","path":"/api/v1/usage","status":200,"duration_ms":14,"auth_mode":"local","auth_aud":"local","auth_via":"local","msg":"request"}
{"request_id":"...","method":"GET","path":"/api/v1/usage","status":400,...}

# redact 回归（单测）
根级与 1–4 层嵌套的 password / token / authorization / cookie → [redacted]；
err.config.headers.authorization 与 err.request 不输出；stack / message 保留。

# CI（PR #2）
push run 46374910161：verify pass 32s / docker pass 1m30s
PR run 46374950909：verify pass 26s / docker pass 1m26s
```

NOT RUN：
- Docker 镜像内 `/api/v1/usage` 复验（CI 只 build 镜像，未起容器打该接口）。
- 浏览器 UI 用量页（本轮不做）。
- cost 计算（无价格源，按决策恒 NULL）。

## 独立 review 修复（2026-11-30）

两个 review agent（standards / spec）对未提交 diff 的结果与处理：

| 发现 | 处理 |
|---|---|
| pino redact 只覆盖两层；`err.config.headers.authorization` 可泄露 | redact 扩到四层；`err` 改白名单序列化，丢弃 config / request；测试补四层与 config 断言 |
| `scanUsageDays` 同步读文件阻塞 SSE | 改 async fs + async generator；路由 `await`；测试改异步 |
| 容器为 UTC，`usage_daily.day` 与宿主本地日错 8 小时 | compose 注入 `TZ`（默认 Asia/Shanghai），文档与 `.env.example` 注明 |
| §3.3 仍写 `?range=7d` 且「未实现」，与 §8 冲突 | 改为 `?days=N` 并指向 §8 |
| usage 扫描不记 `usageMissing`，与 spec 表述不一致 | 明确由预算账本记、扫描跳过，更新不变量 |
| `totalTokens` 与分项不等时 input 口径和预算 `billedTokens` 分叉 | 有 `totalTokens` 时用 `total - output`，测试改用不一致样本 |

未改：请求日志额外带 auth 元数据、`days` 上限 90（属可接受的边界加固，已写入文档）。

## 复盘（待补）
