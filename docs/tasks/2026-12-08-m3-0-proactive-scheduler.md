# TASK-2026-12-08 M3-0 proactive 调度器核心

> 状态：实现 + 单元测试 + 独立 review 完成（2026-12-08；review 3 Major 已修复），待主人过手。设计依据：[`../modules/proactive.md`](../modules/proactive.md) v0.2（2026-12-08 补实现语义）。
> 关键路径：调度器 tick 属 `AGENTS.md` 学习协议的关键路径，主人需过手后才能标完成。
> M3 后续切片：M3-1 `coach-dispatch`（早/晚内容方）、M3-2 `coach-review` / `coach-diagnose`、M3-3 内容情报站。本任务只做调度器与 inbox，不实现内容。

## 问题

`proactive.md` 的触发 / 时间窗 / 授权 / `push_log` 设计已对齐，但没有任何代码。M3 的早计划、晚三对照、周检、issue / mastery 提醒都依赖同一个调度器；没有它，内容模块只能各自造定时器，违反单写者与「调度器不写内容」的边界。

## 目标

gateway 内进程内调度器 + 两张表 + inbox API/CLI：

1. schema v8：`push_authorizations` / `push_log`（按模块文档 DDL）。
2. 授权：默认给 `cli` / `web` × 5 category 幂等播种常驻授权；`pause` / `resume` / `revoke`。
3. 触发注册表：5 个 v1 trigger 的时间定义（早 08:30、晚 21:30、周六 09:00、issue / mastery 20:00）；调度器只调用内容方 `prepare`，不写内容。
4. tick：每 30s（可配）；过期排队 → `skipped(stale)`；`dedupe_key` 唯一；「每天 2 routine + 1 exception」频率上限；provider 空 → `skipped(no_content)`；provider 异常只 warn，不阻塞下一 tick。
5. inbox：`proactive.inbox` 拉取即 `delivered`；`read` / `answer` / `confirm`（敏感内容先确认）/ `badcase` / `stats`。
6. CLI：`marvis inbox`、`marvis inbox read|answer|confirm|badcase|stats`。
7. 调度器在 gateway 监听后启动、shutdown 停止；崩溃后重启按当天 occurrence + `dedupe_key` 幂等补跑。

## 非目标

- 不实现内容方（`coach-dispatch` / `coach-review` / `coach-diagnose` / `mastery` 的 `prepare` 在后续任务接入）。
- 不实现 30 分钟 digest / 合并：当前只有一个内容方，合并分支无法真实触发；M3-2 接第二个内容方时补（届时按模块文档 §4 实现并补测试）。
- 不做 Web inbox UI、IM adapter、PWA / OS 通知。
- 不做免打扰时段的「不主动投递」：v1 通道是拉取式 inbox，23:00–07:30 打开仍可看（模块文档 §4）；免打扰只约束未来的主动通知 adapter。
- 不做自动调整窗口 / 自动改频率。
- 不改内容模块的状态机；调度器只认 `prepare` 返回的 payload。

## 已拍板决策（实现层）

| # | 决策 | 选择 |
|---|---|---|
| 1 | 运行位置 | gateway 进程内 `ProactiveScheduler`（单写者）；`start()` 在 listen 后、`stop()` 在 shutdown |
| 2 | tick | 默认 30s，`MARVIS_PROACTIVE_TICK_MS` 覆盖；测试注入 `now` 与手动 `run()` |
| 3 | 时间基准 | 进程本地时区（容器由 `TZ` 注入）；`date` 用 `YYYY-MM-DD` 本地日 |
| 4 | occurrence 幂等 | 触发级 `trigger_id + scheduled_at` 已有记录即视为处理过；payload 级 `dedupe_key` 唯一兜底 |
| 5 | 多通道 | `dedupe_key` 全局唯一 → 一条消息只落一行；v1 单用户单 inbox，`channel` 记主 adapter（默认 `web`，web 未授权时 `cli`），CLI/Web 都走同一个 RPC |
| 6 | 拉取即投递 | `proactive.inbox` 返回的 `queued` 行同事务置 `delivered`（inbox 可见 = 已送达 adapter）；`read` / `answer` 再由用户动作推进 |
| 7 | 敏感 | `sensitivity='sensitive'` 入队时 `confirmed_at` 为空；inbox 默认不返回；`proactive.confirm` 后才可见（L3 先问） |
| 8 | 频率 | routine 2/天、exception 1/天、weekly 单独；上限按消息逐条扣减，超出预算的 payload 各写 `skipped(frequency)`，不丢 occurrence |
| 9 | provider 契约 | `prepare({trigger,date,now}) -> payload[]`；空数组 → `skipped(no_content)`；抛错 → warn + 不落行，下一 tick 重试，超 stale 后 `skipped(stale)` |
| 10 | 默认授权 | 启动时幂等播种 `cli`/`web` × 5 category 的 active 授权（窗口 / 星期为空 = 不限）；用户可 pause / revoke |
| 11 | skip_reason | 模块文档五值 + `frequency`（实现补：频率超限也要落行，否则 occurrence 会每 tick 重算） |
| 12 | 授权窗口 | `pickChannel` 对 active 授权校验 `days_of_week` / `window_start-end`；paused 授权不校验窗口（消息先入队，由 inbox 隐藏）；revoked / expired 直接排除 |
| 13 | pause 语义 | 不改已排队行为 `skipped(paused)`；pause 只改授权，inbox 隐藏该类别，恢复后未过期消息仍可投递；`paused_until` 到期由下一 tick 自动恢复 active |
| 14 | 敏感门禁 | `confirm` 是唯一放行路径；`proactive.inbox` 无 `include_sensitive` 绕过参数，`read` / `answer` / `badcase` 对未确认敏感行返回 4058 |
| 15 | payload 清洗 | summary / contentRef 截断 500、dedupe suffix 截断 400；逐条 try/catch，单条非法 payload 只 warn，不中止整批 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | schema v8 | must | 空库迁移 → `push_authorizations` / `push_log` 存在，列 / 枚举 / 唯一约束与模块文档一致；v7 旧库升级保留数据 | 单测 |
| R2 | 默认授权 | must | 启动播种两次 → 10 行 active（cli/web × 5），不重复；`revoke` 后再次播种不复活 | 单测 |
| R3 | 时间规则 | must | 固定本地时钟：daily / weekly occurrence 计算正确；`days_of_week` / `window_start/end` 校验正确；stale 判定正确 | 单测 |
| R4 | 去重 | must | 同 `dedupe_key` 入队两次 → 只有一行（`INSERT OR IGNORE`）；provider 重复 payload 记 warn（`deduped` 枚举保留，M3-0 不写计数） | 单测 |
| R5 | tick 入队 | must | fake provider 返回 payload；固定 now 过 08:30 → 一行 `queued`（trigger/category/scheduled_at/stale_after 正确）；再 tick 不重复 | 单测 |
| R6 | 空 / 异常 | must | provider 返回 [] → `skipped(no_content)`；抛错 → warn 且无行，下一 tick 重试，超过 stale → `skipped(stale)` | 单测 |
| R7 | 频率 / 暂停 | must | 当天已有 2 routine 后第 3 条 → `skipped(frequency)`；授权 paused → 仍入队但 inbox 隐藏（恢复后可见，未过期不丢）；窗口 / 星期不匹配 → `skipped(channel_unavailable)` | 单测 |
| R8 | 过期 | must | queued 行 `stale_after < now` → 下一 tick 变 `skipped(stale)`；delivered 不受影响 | 单测 |
| R9 | inbox 状态机 | must | inbox 返回 queued 并置 delivered；`read` → read；`answer` → answered（read_at 同时写入）；sensitive 未确认不可见且拒绝 read/answer/badcase，`confirm` 后可见；无 `include_sensitive` 绕过 | 单测 + RPC 测试 |
| R10 | badcase / stats | must | `badcase` 写入 feedback_type/note；`stats` 按日期范围统计 queued/delivered/read/answered/skipped 与 badcase 数 | 单测 + RPC 测试 |
| R11 | RPC | must | `proactive.*` 未挂载 → 4050 unavailable；参数非法 → -32602；未知 id → 4054 not_found（新增错误码） | 单测 |
| R12 | CLI | must | `marvis inbox` / `read` / `answer` / `confirm` / `badcase` / `stats` 走真实 RPC 形状；`--json` 输出可解析；usage 错误退出码 2 | CLI 单测 |
| R13 | 接线 | must | gateway 启动播种 + `scheduler.start()`；shutdown `stop()`；`health` 不因调度器失败而挂 | 单测 / 启动 smoke |
| R14 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 单写者：scheduler 与 `push_log` 只在 gateway 进程写；CLI / Web 只走 RPC。
- 调度器不写内容：payload 的 `summary` / `content_ref` / 敏感标记由内容方给；scheduler 只负责何时、是否入队。
- `dedupe_key` 唯一；同一 occurrence 不重复排队。
- `push_log` 不存全文；`content_ref` + 一行 `summary` 足够回溯。
- 敏感内容 `confirmed_at` 为空不投递；确认是显式动作，不默认同意。
- `status` 迁移只前进：queued → delivered → read → answered；queued → skipped/failed；不做倒退。
- 过期 routine 标 `skipped(stale)`，不补发旧消息；不为了「按时」发空提醒。
- 失败不阻塞对话 / gateway 启动；tick 异常只记日志。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | schema v8 + `proactive-store`（授权 / push_log / inbox / stats） | R1、R2、R4、R8–R10 | 完成（待过手） |
| 2 | `proactive-timing` 纯函数 + `ProactiveScheduler` + provider 契约 | R3、R5–R7 | 完成（待过手） |
| 3 | `proactive-rpc` + gateway 接线 + CLI `inbox` | R11–R13 | 完成（待过手） |
| 4 | 文档（proactive.md v0.2 / PLAN / AGENTS）+ 全量验证 | R14 | 完成（review 修正后，待过手） |

## 风险

| 风险 | 对策 |
|---|---|
| 进程重启后重复推送 | occurrence 用 `trigger_id + scheduled_at` 判重；payload 用 `dedupe_key` 唯一兜底 |
| 时区 / 夏令时导致 08:30 偏移 | 本地时区按容器 `TZ`；测试固定本地时钟；v1 不做跨时区用户 |
| 频率上限把重要消息挤掉 | weekly 单独计算；exception 共享 1/天，`issue_followup` 与 `mastery_due` 同一天只放行 1 条（digest 合并落地前的已知限制，M3-1 补）；超出预算逐条写 `skipped(frequency)` 留痕，不静默丢 |
| 敏感摘要进日志 | `push_log.summary` 只存一行摘要；日志不打印正文；未确认敏感行不进 inbox、拒绝 read/answer/badcase，无绕过参数 |
| tick 与 gateway 其他后台任务竞争 | 单连接 SQLite + `BEGIN IMMEDIATE`；tick 串行（`running` 标志） |
| provider 慢 / 卡住 | prepare 返回后复核 stale；超时 / 看门狗仍未实现（M3-1 接真实 provider 前补 AbortSignal），当前 `running` 卡死风险记录在案 |

## 证据

2026-12-08 执行：

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm lint`（`biome check .`） | exit 0（`--write` 修过格式 / import 后复跑） |
| `pnpm vitest run <proactive + db + protocol + inbox/bin 8 文件>` | 8 files / 80 tests pass（首轮 3 失败：CLI list 选项解析、auth 输出空格断言、RPC pending 字段断言；review 修正后复跑全绿） |
| `pnpm verify:full` | PASS：typecheck / lint / test / build / smoke 全绿；75 files / 730 tests；smoke 启动真实 gateway（含 v8 迁移）通过 |
| 真实 gateway + 真实 CLI | 临时数据目录启动 `tsx apps/gateway/src/index.ts`（PORT=18799，`MARVIS_PROACTIVE_TICK_MS=1000`）→ `marvis inbox auth` 返回 10 条 active 授权（cli/web × 5）；`marvis inbox` → `inbox empty`；`marvis inbox stats --json` 返回 7 天范围空统计；进程 stop 后清理临时目录 |
| 独立 review | fresh context 只读评审：0 Blocker、3 Major、若干 Minor。Major 全部修复：① 删除 `include_sensitive` 绕过，confirm 唯一放行 + 未确认敏感行拒绝 read/answer/badcase；② 频率上限改逐 payload 扣减并补 overflow 测试；③ payload 截断 + 逐条 try/catch + prepare 后复核 stale。另修：`expirePauses` 自动恢复、RPC 无参方法校验、CLI resume/--category 校验、去掉冗余索引与死代码、补 weekly/seed/delivered/stale_after/read_at/bin 分发测试。延后：prepare 超时看门狗（M3-1）、RPC 内部日志走 pino（M3-1） |

覆盖：`proactive-timing.test.ts`、`proactive-store.test.ts`、`proactive-scheduler.test.ts`、`proactive-rpc.test.ts`、`apps/cli/src/inbox.test.ts`、`db.test.ts`（v8 新增 / v7→v8 升级 / 唯一约束）、`protocol.test.ts`（4050/4054/4058）。

NOT RUN：
- 真实内容方（`coach-dispatch` / `coach-review` / `coach-diagnose` / `mastery` 的 `prepare`）——属 M3-1+；
- Web inbox UI 与真实浏览器；
- 真实模型 provider 的 prepare 超时（契约已定，M3-0 用注入时钟测试）；
- 主人逐行过手（调度器 tick 属关键路径）与独立 review（下一步）。
