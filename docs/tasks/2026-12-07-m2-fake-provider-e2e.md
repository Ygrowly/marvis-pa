# TASK-2026-12-07 M2 fake-provider 会话级 E2E

> 状态：已实现（2026-12-08，`pnpm e2e:memory` PASS），待主人过手。真实模型月度配额耗尽（2026-12-07 探测 HTTP 429，约 2026-12-15 恢复），用本地 fake OpenAI-compatible provider 补 M2-2 / M2-3 / M2-3b 的会话级 E2E。
> E2E 发现真实缺陷并修复：`appendPluginRecord` 是 dsh 实验 API，链接进 profile 的插件与 harness 不共享 `Session` 模块实例，真实会话必抛 `Receiver must be an instance of class Session`；注入追踪改为插件侧车 JSONL `<dshHome>/memory/inject-traces/<session>.jsonl`（详见 `docs/modules/memory-inject.md` §7 / 变更记录 v0.8）。
> 关键路径（抽取接线 / 注入送达 / 旧块替换）按 `AGENTS.md` 仍需主人过手；本任务只补「链路真实运行」证据，不替代过手。

## 问题

M2 的记忆三件套已有单测与 fake-harness smoke，但以下环节没在**真实 gateway + 真实 dsh 会话 + 真实 CLI**里跑过：

- M2-2：`memory extract` 从真实 JSONL 读会话、调用模型适配器、写 candidate + evidence（此前只有单测 / 真实模型 E2E 被配额阻塞）。
- M2-3：gateway 写的注入指令被 `@marvis/memory-inject` 插件消费，块真的进入本轮模型请求（此前只有插件单测 + fake harness）。
- M2-3b：记忆 archive 后，下一轮请求表面用 `surfaceOp replace` 隐去旧块（此前只有 surface 单测，真实会话 NOT RUN）。

真实模型配额不可控，但**链路正确性**不依赖真实模型质量。用本地 fake OpenAI-compatible provider 同时服务 dsh agent loop（SSE）与 gateway 抽取模型（非流式 JSON），即可闭环。

## 目标

一条可重复命令跑完：

1. 起隔离的 fake provider + 真实 gateway（`apps/gateway/src/index.ts`）+ 真实 dsh（`sdk-minimal` profile 指向 fake）。
2. 真实 CLI 发一条会话，`memory extract` 生成 candidate，证据 source_ref 指回会话 JSONL 的真实 seq。
3. `memory confirm` 后下一轮同会话，插件真的把 `[mem:<id>]` 块带进模型请求。
4. `memory archive` 后下一轮，模型请求里旧正文消失、替换说明出现；JSONL 旧事件仍在（append-only）。
5. 会话归档触发 `session_end` 抽取（fire-and-forget）也能在 fake provider 上留下完成记录。
6. 失败时退出码非 0，打印可读断点；成功时输出结构化证据摘要。

## 非目标

- 不评价真实模型抽取 / 注入质量（真实模型 E2E 仍 BLOCKED，恢复后另跑）。
- 不替代 4 周真实命中率、人类 A/B（依赖时间 / 人）。
- 不改 store 状态机、注入算法、插件协议；只加验证脚手架。例外（2026-12-08）：E2E 证明原追踪实现（dsh `appendPluginRecord`）在真实会话必失败，按 dsh 外部插件约定改为插件侧车 JSONL；不改注入 / 替换语义与指令协议。
- 不把 fake provider 接进 `verify:full`（dsh 启动 20–30s，CI 保持快检）。
- 不覆盖 catch_up 触发器（单测已覆盖；E2E 只跑 manual + session_end）。
- 不写生产 `data/`；不碰真实 key / 网络。

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | fake provider 契约 | must | 起 fake server；`stream:true` 请求返回 SSE（含文本块、`finish_reason=stop`、usage、`[DONE]`）；非流式抽取请求返回抽取 JSON；其他请求 400 | E2E 日志 + 单测 |
| R2 | 隔离 | must | 临时 `DSH_HOME` / `MARVIS_DATA_DIR` / `MARVIS_DB_PATH`；profiles 仅复制配置 + junction `node_modules`；不写仓库 `data/` | 脚本路径断言 + 证据摘要 |
| R3 | manual 抽取 | must | 真实 CLI chat 一轮 → `memory extract <session>` → run `completed`；candidate 含 evidence `source_ref = <session>:<seq>`，该 seq 出现在 JSONL 的 user 事件 | CLI JSON + JSONL 断言 |
| R4 | session_end 抽取 | must | 新会话 chat 一轮 → RPC `session.archive` → 轮询（≤30s）出现该会话 `trigger=session_end` 的 completed run，且 fake 收到对应抽取请求 | DB 查询 + fake 请求日志 |
| R5 | 注入送达 | must | candidate confirm → 同会话下一轮 query 命中 → 本轮 fake 请求消息含 `[mem:<id>]` 与正文；侧车 trace `<dshHome>/memory/inject-traces/<session>.jsonl` 有 `kind=inject` 且 `trace.memory_ids` 含该 id | fake 请求捕获 + 侧车 JSONL 断言 |
| R6 | 旧块替换 | must | archive 该记忆 → 同会话下一轮 → fake 请求不再含旧正文、含替换说明；侧车 trace 新增 `kind=replace`，`trace.stale_ids` 含该 id、`replaced_seq` 指向旧注入事件；原注入事件仍在会话日志 | fake 请求捕获 + 侧车 JSONL + 会话日志断言 |
| R7 | 清理与失败可读 | must | 成功/失败都 kill gateway、关 fake server、删临时目录；断言失败打印阶段名与关键值，退出码 1 | 脚本 finally + 运行输出 |

## 不变量 / 边界

- gateway 仍是唯一写者；脚本只读 DB / JSONL，不做状态写入。
- fake provider 不联网、不需要真实 key；`OPENCODE_API_KEY` 仅为满足 profile 的 `apiKeyEnv` 引用。
- 断言对象是 model-visible 请求体（fake 捕获），不是 session 日志正文；会话日志只用于 append-only 与注入事件断言，trace 断言读插件侧车 JSONL。
- 所有等待都有上限（gateway 健康 120s、单轮 chat 180s、session_end 轮询 30s）。
- 临时 profile 的 `node_modules` 用 junction 指回真实 profile，避免复制 1.5k+ 文件；配置副本单独改 baseURL。
- 本机集成测试：`data/dsh/profiles/sdk-minimal` 是 git-ignored 本地前置（`docs/OVERVIEW.md`）；`pnpm e2e:memory` 自行构建三个插件，preflight 校验 profile 与 `dist/`，缺失时直接报错。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | `scripts/fake-openai.ts` + 单测 | R1 | 完成（5 tests） |
| 2 | `scripts/e2e-memory.ts` 启动/隔离/清理骨架 | R2、R7 | 完成 |
| 3 | 抽取切片（manual + session_end） | R3、R4 | 完成 |
| 4 | 注入 + 旧块替换切片 | R5、R6 | 完成（trace 改侧车 JSONL） |
| 5 | 文档与证据收口 | R1–R7 | 完成 |

## 风险

| 风险 | 对策 |
|---|---|
| pi-ai / OpenAI SDK 对 SSE 有额外字段要求 | 以真实 dsh 请求验证；失败时读 dsh 错误并按实际字段补齐 |
| 中文无空格 query 与 trigram FTS 匹配弱 | E2E 用带空格的多 term query 验证链路；这是已知 v1 检索假设，不混入本任务结论 |
| dsh 首次初始化 20–30s | 健康检查后单轮超时 180s；初始化超时 env 调至 120s |
| Windows junction / 进程清理残留 | `fs.symlinkSync(..., 'junction')`；`finally` 先解 junction，再杀进程树（win32 `taskkill /T`）、重试删目录；删不掉时保留路径并打印 |
| session_end 抽取是 fire-and-forget | 轮询 DB / fake 请求日志，上限 30s，超时即失败 |

## 证据

- 单测：`vitest run plugins/memory-inject scripts/fake-openai.test.ts` → 6 files / 29 tests passed（2026-12-08 复跑）。
- 可重复性：`pnpm e2e:memory` 先跑 `pnpm build:plugins` 再执行脚本（不再读上次 build 的 dist）；脚本启动前 preflight 校验 `data/dsh/profiles/sdk-minimal`（git-ignored 本地前置）与三个插件 `dist/plugin.js`，缺失时直接报错并指向 `docs/OVERVIEW.md`。失败路径实测：临时移走 `plugins/memory-inject/dist` → 直接 `tsx scripts/e2e-memory.ts` → `e2e:memory FAIL: plugin dist missing ...; run "pnpm e2e:memory"`，exit 1，未启动任何进程（dist 已恢复）。
- E2E：`pnpm e2e:memory` → PASS（2026-12-08 复跑）。关键证据：session A `session-1de9a59845a74c928f8bf5013efc7cfb`，candidate `mem-22fb7616-2fef-41d4-9eca-a3178fb235c4`，evidence `session-1de9a59845a74c928f8bf5013efc7cfb:5`（JSONL user 事件）；注入消息 `3dabd742-177c-424b-9648-e32e771848f6`（seq 17）出现在 model-visible 请求且 `memory_ids` 侧车 trace 命中（trace 文件名按 `<session>.jsonl` 断言）；archive 后下一轮请求旧正文消失、出现「旧条目已失效」，replace trace `replaced_seq=17`、replacement `46c68596-7d9e-42cd-b255-9a1cbb8e0659`、原事件仍在日志；session B `session-9b853970c2bb48b984faa4dc758116e8` archive 后 30s 内 `trigger=session_end` completed 且 fake 收到载有第二段用户文本的抽取请求（fake requests：agent 4 / extract 2）。临时目录已自动删除（无 `marvis-e2e-*` 残留）。
- 回归：`pnpm verify:full` → PASS（2026-12-08，70 files / 673 tests；typecheck / lint / test / build / smoke 全 exit 0）。
- 未跑：真实模型 E2E（BLOCKED 配额约 2026-12-15）、catch_up 触发器、Web 端。

## 关键路径 / 人工过手点

- 抽取接线、注入指令消费、旧块替换属关键路径；主人过手待办（用户 2026-12-07 明确暂缓，先补未验收项）。
