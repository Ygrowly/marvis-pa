# M1 RETRO · 统一入口（2026-11-30）

> 状态：M1-0 … M1-6 已实现并合并（PR #1–#3，CI `verify` + `docker` 全绿）。M1 验收 ①③⑤ 通过；② CLI 通过、Web 真实浏览器 NOT RUN；④ Tailscale/Caddy 手机访问暂存至 M1.5（NOT RUN）。**M1 不宣布完整完成**，只宣布本地链路可演示。
> 证据只写本轮实际跑过的命令与输出；没跑的都标 NOT RUN。

## 1. 验收矩阵

| # | 验收条件 | 结果 | 证据 |
|---|---|---|---|
| ① | 本地 `docker compose up` 一键启动 | PASS | 合并后 main 复跑 M1-4 E2E：`compose config` 通过、镜像构建、容器 healthy、`GET /` 200 |
| ② | CLI 与 Web 都能对话、刷新 / 重连可续 | 部分 | CLI 真实 provider 对话返回 `DOCKER OK`；Web 登录 / 会话 / 发送 / 取消 / `resync` 有 jsdom 单测；真实浏览器交互 **NOT RUN** |
| ③ | 容器重启后会话不丢 | PASS | `docker compose restart app` 后 `history` 仍为 2 条、`last_seq` 不变 |
| ④ | Tailscale/Caddy 下手机可打开 Web | **暂存** | 2026-11-30 主人决定暂存至 M1.5 上云时一起验；本地未配置 Tailscale / Caddy，无手机端实测（NOT RUN） |
| ⑤ | `git push` 后 CI 通过 | PASS | PR #1–#4 的 `verify` + `docker` 均通过；ruleset 已把两项设为 required |

### M1 清单里明确延后的项

| 项 | 状态 | 原因 |
|---|---|---|
| CLI quick capture / today / evening | 延后 | 随 M2/M3 对应模块接入，M1 验收不依赖 |
| Web 今日计划 / 晚三对照 / 周检 / PWA | 延后 | 同上；PWA 在 M1.5 |
| 推送通道抽象接口 | 未实现 | M3 inbox / proactive 时再定；M1 验收①–⑤不依赖，避免提前抽象 |

## 2. 链路与模块

```text
CLI ─┐
     ├─ HTTP/SSE ─→ Hono gateway ─→ dsh harness ─→ 模型 provider
Web ─┘                │  │  │
                      │  │  └─→ JSONL 会话日志（真相）
                      │  ├────→ SQLite 投影（gateway_sessions / usage_daily）
                      │  └────→ backup runner（VACUUM INTO + tar → backups/）
                      └──────→ 事件总线（turn 事件 → SSE / 索引）
```

| 切片 | 内容 | 证据 / 文档 |
|---|---|---|
| M1-0 | SQLite + 会话索引投影 | [`modules/gateway.md`](modules/gateway.md) §5 |
| M1-1 | JSON-RPC + 单用户 auth（local / password） | §3–§4 |
| M1-2 | CLI：login / chat / sessions / history / cancel / replay | §3 |
| M1-3 | Web：React + Vite、SSE、刷新恢复 | §4 |
| M1-4 | Docker 本地一键启动 + CI | §7.1；[`tasks/2026-11-30-m1-4-docker.md`](tasks/2026-11-30-m1-4-docker.md) |
| M1-5 | pino 请求日志 + `/api/v1/usage` | §8；[`tasks/2026-11-30-m1-5-observability.md`](tasks/2026-11-30-m1-5-observability.md) |
| M1-6 | 每日备份 + `pnpm restore` | §6/§7.1；[`tasks/2026-11-30-m1-6-backup.md`](tasks/2026-11-30-m1-6-backup.md) |

## 3. 为什么这样设计（取舍 + 代价）

| 决策 | 取舍 | 代价 |
|---|---|---|
| Hono 薄 BFF，不用 Kong / LiteLLM / Open WebUI | 单用户、本地优先；数据模型要贴 coach / 记忆，不要通用网关的多租户模型 | 没有现成 RBAC / 插件生态；路由、鉴权、SSE 全部自己维护 |
| JSON-RPC + SSE，不用纯 REST / WebSocket | 方法语义稳定、错误码统一；SSE 断线重连与 `Last-Event-ID` 简单 | 无 token 级 delta；dsh 只在 step 结束提交事件 |
| 单写者：gateway 独占 SQLite 写 | 避免多进程锁与投影不一致；CLI/Web 只读 API | gateway 是单点；重启窗口内不能写 |
| JSONL 是真相，SQLite 是投影 | 崩溃可重放、投影可重建；`usage_daily` 每次从日志重算 | 扫描随日志增长；M1 只接受本地规模 |
| 本地 loopback 无 auth / 远程密码 + Cookie | 本地零摩擦；远程必需显式开启密码 | 两套鉴权路径、CSRF / Origin 规则要分开测 |
| pino JSON + request_id | 低依赖、stdout 交给 Docker / 宿主 | 没有指标 / Trace 后端；M4 再评估 OTel / Langfuse |
| `cost_usd` 恒 NULL | 没有可信价格源，不猜 | 只能看 token，不能看钱 |
| 备份 `VACUUM INTO` + tar，不用 litestream | 在线一致性快照、零新依赖、可人工检查 | 全量复制，日志大时慢；无 PITR |
| 备份定时放在 gateway 内 | M1 没有调度器；启动 + 每小时检查足够 | 与 M3 调度器会有一次迁移 |

## 4. 真实踩过的坑

| 坑 | 根因 | 修复 | 落点 |
|---|---|---|---|
| `docker compose up` 后 gateway 不健康，只停在 profile 初始化 | entrypoint 把整个 `node_modules` 复制到 Windows bind mount，`cp` 挂起 >2min | 只播种 4 个配置文件，`node_modules` 软链到镜像内 `/opt/dsh-profile` | `docker/entrypoint.sh` |
| 密码哈希正确但登录 `invalid password` | PowerShell 5.1 管道传 UTF-8 **带 BOM** + CRLF，哈希把 BOM 算进去 | 读 stdin 后剥 `\uFEFF` 和行尾；加回归测试 | `hash-password.ts` / `.test.ts` |
| 本地 `verify:full` lint 失败，Linux CI 却过 | `core.autocrlf=true` 检出 CRLF，Biome 按 LF 校验 | `.gitattributes` 强制 `* text=auto eol=lf`；工作区文件规整 | `.gitattributes` |
| Compose 把 `AUTH_PASSWORD_HASH` 的 `$salt` 插值成空 | Compose 会展开 env_file 的 `$` | 值必须单引号包住；文档 + `.env.example` 标注 | `compose.yaml` / gateway.md §7 |
| 日志 redact 只覆盖两层，HTTP 错误的 `config.headers.authorization` 会泄漏 | pino 默认序列化错误的所有可枚举字段；wildcard 深度不够 | redact 扩到四层；`err` 改白名单（type/message/stack/code/cause），丢弃 `config`/`request` | `logger.ts` |
| 用量「日」在容器里错 8 小时 | 容器默认 UTC，按进程时区分日 | compose 注入 `TZ`（默认 `Asia/Shanghai`）；本地用系统时区 | `compose.yaml` / gateway.md §8 |
| Windows 下 tar 报 `Cannot connect to C: resolve failed` | GNU tar 把 `C:\...` 当远端主机 | spawn 时 `cwd` 到目录，archive / `-C` 全用相对名 | `backup.ts` / `restore.ts` |
| 备份中途被杀会留下截断的 `daily-*.tar.gz`，当天不再重备 | tar 直接写最终文件名 + 幂等只看存在 | 先写 `.tmp-archive-*` 再 rename；24h 清理残留 | `backup.ts` |
| 恢复旧 daily 时 pre-restore 备份的 prune 可能删掉源归档 | pre-restore 走正常保留策略 | pre-restore 传 `prune:false`；恢复前先把归档复制进 staging | `backup.ts` |
| 恢复跨卷 rename 抛 EXDEV，旧 DB 已被挪走 | 直接 rename 到 `MARVIS_DB_PATH` | db / sessions / marvis 先复制到目标同卷临时名，再 rename 交换；profile 配置也先 `moveAside` | `backup.ts` |
| Docker `-p 8894:8787` 映射了但宿主连不上 | gateway 默认 `HOST=127.0.0.1`，容器内只绑 loopback | 手动 `docker run` 时补 `HOST=0.0.0.0`（compose 已设置） | E2E 脚本 |
| 恢复脚本把 health 503 当成「gateway 没跑」 | `status < 500` 判断 | 任何 HTTP 响应都视为端口被占用，拒绝恢复 | `scripts/restore.ts` |

## 5. 面试问答（30 秒版 + 追问）

**Q1：为什么 CLI / Web 不直连 dsh，而要多一个 gateway？**
30 秒：dsh 是单进程运行时，会话、预算、取消、事件日志都需要一个唯一写者；gateway 做鉴权、JSON-RPC、SSE 和投影，CLI/Web 只是客户端，远程访问也只暴露 gateway。
追问：gateway 挂了怎么办？→ 事件日志是真相，重启后索引重建；SSE 客户端 `resync` 用 `session.history` 补缺口。

**Q2：为什么用 SSE 而不是 WebSocket？**
30 秒：这里只有服务器 → 客户端单向事件，SSE 自带断线重连和 `Last-Event-ID`，代理配置简单；WebSocket 的双向能力用不上。
追问：没有 token 级流式？→ dsh 只在 step 结束提交完整消息，v1 不造假流式；按 step 渲染。

**Q3：为什么 JSON-RPC 而不是 REST？**
30 秒：方法少但语义强（`chat.send` / `chat.cancel` / `session.history`），统一 envelope 和错误码比堆 URL 更省；CLI 和 Web 共用一套类型。
追问：怎么防重复发送？→ `client_msg_id` 幂等窗口在 TurnRegistry；进程重启会丢窗口，这是已记录边界。

**Q4：单写者 + SQLite 怎么保证一致？**
30 秒：gateway 是唯一写者，WAL + busy_timeout；`gateway_sessions` / `usage_daily` 都是投影，日志能重建，所以投影坏了可以重算。
追问：多开一个 gateway 会怎样？→ 没有分布式锁，v1 明确不支持多实例；Docker 只起一个 app。

**Q5：auth 为什么两套模式？**
30 秒：本地 loopback 零摩擦（`AUTH_MODE=local`）；远程必须 `password` + JWT Cookie/Bearer + CSRF + Origin 校验。local 模式拒绝绑定非 loopback，防止误暴露。
追问：Cookie 与 Bearer 怎么区分？→ Web 用 HttpOnly Cookie，CLI 用 Bearer；同一 JWT，aud/via 进日志。

**Q6：可观测为什么先做请求日志和用量，不做 Prometheus？**
30 秒：单用户本地部署，先要能追一次请求和看 token；pino JSON + request_id + `/api/v1/usage` 成本最低。指标后端 M4 再评估。
追问：日志怎么防泄漏？→ 只记元数据，不记正文/header；redact 四层 + `err` 白名单；`cost_usd` 没有价格源就 NULL。

**Q7：备份为什么用 `VACUUM INTO`，不直接拷 `.db`？**
30 秒：WAL 模式直接拷文件会拿到不一致状态；`VACUUM INTO` 用只读连接生成一致快照，再和 JSONL、配置一起 tar。
追问：7 日 + 4 周怎么算？→ 最近 7 个 daily，加最近 4 个 ISO 周各最早一个；同一文件可同时是 daily 和周代表。
追问：恢复为什么要求停 gateway？→ 单写者；脚本探测健康端点，有 HTTP 响应就拒绝，先做 pre-restore，再用同卷临时名交换。

**Q8：CI 怎么防止「本地过、合并坏」？**
30 秒：`verify`（typecheck / lint / test / build / smoke）和 `docker`（镜像构建）都设为 required checks，strict 要求分支先 rebase 最新 main；PR #1–#3 都跑过。
追问：为什么 Docker job 只 build 不起容器？→ M1 的容器 E2E 用真实 provider，成本与时间不适合每次 push；build 先挡住 Dockerfile / lockfile 回归。

## 6. 关联翻阅本

| 条目 | 本项目落点 | 状态 |
|---|---|---|
| §48–54 模型路由 / 成本 / 可观测 | pino 请求日志、`usage_daily`、`cost_usd=NULL`、request_id | 待闭卷自测 |
| §81–88 生产化平台与交付 | Dockerfile / compose、健康检查、CI required checks、备份恢复 | 待闭卷自测 |

> 只记自己验证过的：①③⑤ 和 CLI 对话是实测；Web 真实浏览器、④ 远程访问是 NOT RUN，不写「已会」。

## 7. 如果重造

1. **RPC 参数校验从第一天用 schema**（Zod 或手写生成的类型），而不是每个方法手写 `isRecord`；M1 的错误码已经统一，参数校验仍是散点。
2. **备份从一开始就流式 tar**，不先完整 stage 再打包；当前实现简单可靠，但 sessions 大时是双倍磁盘 IO。
3. **Web 真实浏览器 E2E 提前到 M1-3**：jsdom 单测覆盖了状态机，但没有覆盖 EventSource / Cookie / 代理行为，这是 M1 验收的缺口。
4. **TZ 与数据目录从第一天显式化**：容器 UTC 与宿主本地日的坑本可以避免。
5. **调度抽象提前半层**：备份现在用 gateway 内定时器，M3 调度器接入时要迁移；如果重造，会先定义一个 `Job` 接口，M1 只实现 daily backup。

## 8. 未验证 / 下一步

- **NOT RUN**：Tailscale/Caddy 手机访问、真实浏览器交互、第二个 provider、真实用户数据恢复、备份跨真实周老化、云部署（M1.5）。
- 下一步（2026-11-30 已决定）：**④ 暂存至 M1.5 上云时一起验；直接进 M2 记忆层**。M1 本地链路收口，不宣布完整完成。
