# Marvis PA · 实施方案

> 里程碑、任务分解、验收、风险、教材映射。架构决策见 `ARCHITECTURE.md`。
> 节奏约定（2026-11-22 主人放宽）：边开发边学习，不设每日时长上限；但**每个里程碑必须出可演示的东西**，防烂尾。

---

## 0. 总览

| 里程碑 | 内容 | 预估 | 验收（可演示、可测） |
|---|---|---|---|
| **M0** 骨架 | TS 工程 + LLM 抽象 + JSONL 会话 + SQLite + Hono gateway 骨架 + CLI 最小对话 | ~2 周 | 崩溃可恢复；换模型不改业务代码；CLI 经 gateway 流式对话 |
| **M1** 统一入口 | CLI + Web + 本地 Docker + CI/CD（Hono BFF） | ~3 周 | 本地一键启动；CLI/Web 可对话；远程（Tailscale/Caddy）可用 |
| **M1.5** 上云（可选） | Lightsail + Caddy + Turso + PWA / 远程访问 | ~1 周 | 手机可用；一条命令部署云端 |
| **M2** 记忆层 v1 | 四类记忆 + 提取钩子 + 注入策略 + 命中率评测 | ~5 周（重投） | 记忆命中率 4 周数据；首轮 A/B 盲评 |
| **M3** 主动性 v1 | 调度器 + 时机判断 + 采纳率 + 内容情报站日报 | ~3 周 | 推送采纳率有数；时机 badcase 记录 |
| **M4** 评测面板 | §8 四项 + PA 两项指标 + 轨迹观测面板 + agent eval 全量 | ~2 周 | 指标面板连续出数，简历数字从这来 |
| v1.x | 交付域引擎（验证门禁，Go 写）+ profile-serve（MCP 开放接口）+ IM/移动端入口（飞书/微信/自有 App） | 顺延 | 10-27 研究现成，不废 |

关键路径：M0 → M1 → **M2（主讲点，重投）** → M3 → M4；M1.5 上云可选，不阻塞主路径。M2 是最大的风险也是最值钱的资产，前面两个里程碑都要为它铺路（会话日志是提取的原料，gateway/CLI/Web 是命中率统计的载体）。

---

## M0 · 骨架（~2 周）

**目标**：dsh 地基跑通 + 第一个自研插件上线 + 工程规范就位。不追求功能，追求「地基的形状对、源码读进去」。

> 进度（2026-11-27，M0 验收已过）：骨架、预算守卫、工具权限、崩溃恢复、断线重连均在真实 provider（opencode-go / `deepseek-v4.1-flash`）下验证。证据、面试问答与未验证项见 [`M0-RETRO.md`](M0-RETRO.md)；预算口径见 [`modules/budget-guard.md`](modules/budget-guard.md)，工具口径见 [`modules/tools.md`](modules/tools.md)。gateway 启动时统一 `MARVIS_WORKSPACE` 默认仓库根，修复 `file_read` 与 dsh cwd 不一致。

- [x] **环境**：**Node 24+**（dsh 要求）+ pnpm；monorepo 结构 `plugins/*`（dsh 插件）+ `apps/*`（cli、web、gateway 客户端）+ `packages/*`（共享库）
- [x] TS 工程规范：tsc + vitest + biome（lint 规则从第一天就上——Lauren Tan：纠正固化为规则，不写文档）
- [x] **dsh 跑通**：`sdk-minimal` profile 起服务，CLI 经 gateway 连上对话；模型适配器接一个 provider（配置可换）——`opencode-go`（pi-ai / OpenAI-compatible，`deepseek-v4.1-flash`）真实对话已验证
- [x] **gateway 骨架**：Hono + `/api/v1/health` + `/api/v1/rpc` echo + SSE echo；CLI 通过 gateway 对话（localhost，无 auth）——新增 `/api/v1/chat` 与 `/api/v1/chat/stream`（M1-3 后已删除，统一走 JSON-RPC + `/api/v1/events`）
- [x] **第一个自研插件** `plugin/budget-guard`：单轮步数 / 时间 + 每日 token；80% 预警、100% 安全停止——挂 dsh 事件钩子实现，不碰内核；口径见 [`modules/budget-guard.md`](modules/budget-guard.md)
- [x] **会话日志消费**：读 dsh 仅追加事件日志，写一个 replay 小工具验证崩溃恢复（重放重建状态）——`marvis replay <session.jsonl>`；真实 provider 下 mid-turn kill → 重启 resume → 回答出上一轮口令，已验证
- [x] 工具权限三级标注落地：先注册 3 个工具（`memory_note`、`file_read`、`web_search`），L2/L3 走 dsh 审批策略——真实模型下 L1 成功 + 审计、L2/L3 无审批服务时 fail-closed 已验证；真实审批链路 M3 接 approval 插件时补；口径见 [`modules/tools.md`](modules/tools.md)
- [x] 测试：gateway 路由 / SSE echo、会话重放
- [x] 测试：预算预警 / 停止 / 临时加预算

**验收**：① 对话中途 kill 进程，重放日志恢复上下文；② 配置文件换 provider，插件代码零改动；③ 预算超限时有预警 + 安全停止，而不是死循环（模型降级 M1、上下文压缩 M2）；④ `budget-guard` 以标准 `dsh-plugin` 形态可独立安装/卸载；⑤ CLI 经 gateway 收到流式回显，断线可重连。状态：①③⑤已验证；② 只实测 opencode-go，第二个 provider NOT RUN；④ 安装已验证、卸载本次未重跑。证据见 [`M0-RETRO.md`](M0-RETRO.md)。

**教材**（边做边读，≤30min/天）：dsh 官方仓库（58 个能力包挑核心的读：插件生命周期、会话日志、工具注册）→ 《深入浅出 DeepSeek Harness》官方连载（含 learning-coach 示例插件——正是我们 coach 族的跑例）→ Cordis 文档（`apply(ctx)`/可逆效果/事件总线）；Inno Agent 源码留作 M2 参照（`docs/RESEARCH.md` §2）。

**风险**：dsh Developer Preview 的 breaking changes。对策：锁版本；升级前先跑 M4 回归集（评测层提前有真实用户）。

## M1 · 统一入口（~3 周）

**目标**：本地一键启动，CLI + Web 都能用；工程化链条一次到位。

- [x] `gateway/api`：**Hono BFF**——会话索引、SSE、单用户鉴权（本地 loopback 无 auth / 远程密码 + Cookie）、静态 Web；**CLI/Web 唯一入口**（M1-1 / M1-3）
- [ ] `cli`：chat / quick capture / today / evening；本地/远程同一 API；token 存 `~/.config/marvis/config.json`（0600）——chat / sessions / history / cancel 已实现（M1-2）；quick capture / today / evening 随对应模块接入
- [x] `apps/web`：React + Vite SPA——登录（远程）、会话、聊天、SSE（M1-3）
- [ ] `apps/web`：今日计划 / 晚三对照 / 周检入口随 proactive / coach 模块接入；PWA 后补
- [x] Dockerfile + docker-compose（app；Caddy 留 M1.5）；数据卷本地优先；本地 E2E：密码登录 / 真实对话 / 重启持久化通过
- [x] GitHub Actions：lint → test → build → Docker build；云部署留到 M1.5（`verify` + `docker` job 首跑通过）
- [x] 基础可观测：pino 请求日志 + `/health` + `/api/v1/usage`（tokens 每日重算；无价格源，cost 恒 NULL）——本地 `verify:full` 与 PR #2 CI `verify` + `docker` 通过
- [x] **备份**：SQLite + JSONL 每日打包到数据目录的 `backups/`（开发 `data/backups/`，Docker `E:\marvis-data\backups`），含恢复脚本；云上后再加 Turso 导出——gateway 启动 + 每小时检查；`VACUUM INTO` + tar；保留 7 日 + 4 周；`pnpm restore`；本地与容器 E2E、PR #3 CI `verify` + `docker` 通过
- [ ] 推送通道抽象接口预留（CLI/Web inbox；IM adapter v1.x）——随 M3 inbox，不阻塞 M1 验收①–⑤

**验收**：① 本地 `docker compose up` 一键启动；② CLI 与 Web 都能对话、刷新/重连可续；③ 容器重启后会话不丢（事件日志在卷里）；④ Tailscale/Caddy 下手机可打开 Web；⑤ `git push` 后 CI 通过。状态（2026-11-30）：①③⑤通过；② CLI 通过、Web 真实浏览器 NOT RUN；④ 按主人决定暂存至 M1.5，不在本地继续验。证据、坑与面试问答见 [`M1-RETRO.md`](M1-RETRO.md)；M1 本地链路收口，不宣布完整完成。

**教材**：云原生 PDF 全链路（容器化/CI-CD/健康检查/配置外置四判断）、Goose（系统级 Agent 架构参考，读不抄）。

**风险**：本地 Docker/Windows 路径与卷权限。对策：数据卷固定 `E:\marvis-data`，容器内 `/data`；备份/恢复脚本先跑通。AWS 费用留到 M1.5，账单告警 5 美元。

## M1.5 · 上云（可选，~1 周）

> **云选型拍板（2026-11-26）**：阿里云飞天计划学生机（学生认证免费领 ECS，够用且零成本）等值替换 Lightsail；M1.5 清单一列的 Lightsail 均按此理解。AWS 概念（EC2/Lightsail/账单告警）面试时对照着讲即可，不重复买两份。若学生机名额/续费出问题，备选腾讯云云+校园（约 9.9 元/月）。

**目标**：同一镜像上云（Lightsail→阿里云学生机）；手机/外面随时能用；云作为可选部署，不阻塞主路径。

- [ ] Lightsail + Docker + Caddy TLS + 域名（或 Tailscale）
- [ ] Turso 或 SQLite 持久卷；数据从本地导出/导入
- [ ] `AUTH_MODE=password`；`AUTH_SECRET` / `AUTH_PASSWORD_HASH`；CLI token
- [ ] 每日备份回本机 `E:\marvis-data\backups`；恢复演练
- [ ] PWA manifest / 安装到主屏（Web Push v1.x）
- [ ] GitHub Actions 部署（tag 触发）；健康检查

**验收**：① 手机 4G 可打开 Web；② 云重启后会话不丢；③ 本地备份可恢复；④ 一条命令回滚到上一镜像。

**教材**：云原生 PDF 的交付/运行/治理；Caddy 文档。

**风险**：AWS 费用与公网暴露。对策：Lightsail 固定价 + 账单告警 5 美元；只开 443；单用户密码 + TLS；Tailscale 优先。

## M2 · 记忆层 v1（~5 周，重投）

**目标**：主讲点。四类记忆跑通「提取 → 存储 → 注入 → 度量」全闭环。

> 进度（2026-12-03）：M2-0 store 层 + M2-1 治理层完成——`marvis.db` v3 迁移（scope / authority / pinned / rejected-value tombstone / append-only audit）；转正分层：`user_stated` 直接 active，`inferred` preference/procedure 人工确认，`inferred` fact/event 证据转正；低价值候选 30 天自动归档；导出 schema v2（带 scope / authority / pinned）；57 例 store/db 单测；M2-1b `memory.*` RPC + CLI 审核命令完成；M2-0/M2-1/M2-1b 已随 PR #5 合并。M2-2 切片 1–3：schema v4 `memory_extract_runs`、会话事件切片（`source_ref=<session_id>:<seq>`）、抽取核心 AI 初稿（同次调用去重 / 严格校验 / OpenAI-compatible 模型适配器 / 异常收口）、触发接线（`memory.extract` RPC / CLI / `session.archive` / 启动补跑），抽取核心待主人过手。M2-3 注入：核心（active + scope + 阈值 0.35 + 加权排序 + 去重/多样性 + 场景预算 + 契约块）、per-session 指令文件、`@marvis/memory-inject` 插件（第一步 `agent/pre-step` 注入 `source.kind='memory-inject'`）、`plugin:marvis/memory-inject` 记录、抽取隔离，AI 初稿完成，待主人过手；真实模型触发 / 真实注入 E2E 未跑。独立 review 9 条 + 转正分层 5 条 + M2-1b 5 条问题已修复；M2-3 独立 review 4 条已修复。2026-12-05：usage 权重 v1 置 0（`used_count` 未接线，避免高频注入被反向惩罚）；`result` 补 `diversity_drop` / `prepare_failed`；旧注入块投影（M2-3b）已实现：gateway 从会话日志读仍在 surface 的旧块并按当前 store 状态重算替换内容，插件用核心 `user/message` + `surfaceOp replace` 改请求表面，日志 append-only；注入目标集 9 files / 87 tests、全量 54 files / 526 tests、`verify:full` PASS；真实会话替换待主人过手 / NOT RUN。第二轮独立 review 修复：surface 顺序阴影、替换块预算、`session_end` 续抽、run 成本写入、文档口径；跨 run 幂等、Docker 旧卷 profile 自动迁移、relevance 阈值校准列为已知限制。事件日志口径已按 M2-1 决议修订（DOMAIN #2）：记忆状态以 DB + audit 为准。2026-12-05（M2-4）：mastery 切片 1–3 实现——schema v5（5 张表 + 4 个模板）、profile clone/update、断点/关键点/题卷/证据、K0–K4 状态机、复检/contest/due/summary、`mastery.*` RPC 与 `marvis mastery` CLI；58 files / 574 tests、`verify:full` PASS；闭卷题卷生成 + 独立 judge（切片 4）待做，状态机待主人过手。2026-12-05（M2-5）：coach-goals 实现——schema v6（goals / obstacles / strategies）、目标状态机、active 上限 3、全局唯一主障碍、策略同 goal 校验、`coach.*` RPC、`marvis coach` CLI、断点提议委托 mastery；63 files / 625 tests、`verify:fast` PASS；真实 gateway + CLI 链路已跑通，独立 review 4 条 Minor 已修复，待主人过手。2026-12-05（M2-6）：eval seed 实现——schema v7（eval_sets / eval_runs / badcases）、`goal_entry` 12 条 / `memory_inject` 13 条 seed、确定性 runner（真实 `coach.*` RPC + `injectMemories`）、`eval.ab` 比较 `chat` vs `morning_plan` 预算、`eval.*` RPC、`marvis eval` CLI、gateway 启动幂等 seed；67 files / 653 tests、`verify:full` PASS；真实 gateway + CLI：goal_entry 12/12、memory_inject 13/13、A/B `delta=0.094`（chat 0.927 vs morning_plan 0.833，wins a=4 b=0 tie=9）；独立 review 2 Major + 3 Minor 已修复；第二轮 review 2 Major（A/B pinned 计入 subject 上限、`eval.run --scenario` 假失败）已修复并补回归测试（67 files / 653 tests，`verify:full` PASS），待主人过手。M2 closeout（2026-12-06）：同 session 抽取进程内串行锁 + eval seed 内容变化自动升版（67 files / 657 tests，`verify:full` PASS），待主人过手。2026-12-08：fake-provider 会话级 E2E `pnpm e2e:memory` PASS（真实 gateway + 真实 dsh + 真实 CLI；manual 抽取 / 注入送达 / 旧块替换 / session_end 抽取）；同时发现并修复 `appendPluginRecord` 在真实会话抛 `Receiver must be an instance of class Session`（dsh 实验 API + 链接插件模块实例不一致），注入追踪改插件侧车 JSONL；真实模型 E2E 仍 BLOCKED（配额约 2026-12-15 恢复）。

- [ ] `memory-store` / `memory-extract` / `memory-inject`：四类记忆、candidate + evidence、FTS5 检索、session_end + 手动 + 补跑、分场景预算；设计见 [`modules/memory-store.md`](modules/memory-store.md)、[`modules/memory-extract.md`](modules/memory-extract.md)、[`modules/memory-inject.md`](modules/memory-inject.md)——store + 治理层 + RPC / CLI 完成，extract / inject 已实现、关键路径待过手
- [ ] 旧注入块投影（M2-3b）：本会话注入过的记忆变化时，用核心 `user/message` + `surfaceOp replace` 在请求组装层替换旧块；任务卡见 [`tasks/2026-12-05-m2-3b-memory-stale-projection.md`](tasks/2026-12-05-m2-3b-memory-stale-projection.md)——已实现（2026-12-05，单测）；2026-12-08 真实会话 E2E PASS，待主人过手
- [ ] `mastery`：K0–K4 + 断点 + 证据；闭卷才算掌握；设计见 [`modules/mastery.md`](modules/mastery.md)——切片 1–4 已实现（schema v5 / profile / 断点 / 关键点 / 题卷 / 证据 / K 状态机 / RPC / CLI / 关键点建议 / 题卷生成 / 独立 judge / `check()`），真实 gateway + CLI 链路已用 fake provider 打通，真实模型 E2E 受 provider 配额阻塞；状态机与 check 待主人过手
- [ ] `coach-goals`（M2 后半）：目标录入 / 现状盘点 / 障碍 / 策略；设计见 [`modules/coach-goals.md`](modules/coach-goals.md)——schema v6 + store / RPC / CLI 已实现（2026-12-05，`coach.*` + `marvis coach`），目标状态机与 active 上限已测试，独立 review 4 条 Minor 已修复，待主人过手
- [ ] `profile-serve` 延后 v1.x：边界已定，实现细节上云前再定；见 [`modules/gateway.md`](modules/gateway.md) §10；M2 不占时间
- [ ] 评测集 v1（M2-6）：schema v7 + `goal_entry` 12 条 / `memory_inject` 13 条 seed + 确定性 runner + `eval.ab` + RPC / CLI——已实现（2026-12-05；closeout 后 67 files / 657 tests，`verify:full` PASS；真实 gateway + CLI 基线见上），独立 review 2 Major + 3 Minor 已修复；第二轮 review 2 Major（A/B pinned subject cap、`eval.run --scenario` 假失败）已修复并补回归测试；closeout 修复（抽取串行锁 / seed 内容升版）已实现，待主人过手
- [ ] 习惯判定、`dispatch` / `review_attribution` seed、4 周生产命中率、人工 A/B 盲评（验收口径见 `modules/memory-*.md` / `modules/eval.md`）

**验收**：① 记忆命中率连续 4 周有数据；② A/B 盲评有第一轮对照结果（哪怕不显著，如实记）；③ 我能用 CLI 翻看「它都记住了我什么」并改掉错的；④ `goal_entry` seed eval 有基线；⑤ candidate 审核 + 敏感导出脱敏跑通。状态：③④⑤ 已完成（④ 由 M2-6 baseline 提供）；① 用 `memory_inject` 确定性基线替代，4 周生产数据 NOT RUN；② 用 `eval.ab`（chat vs morning_plan）确定性对照替代，人工盲评 NOT RUN。

**教材**：MemGPT（主存/外存分层思想）、Joye 简历（钩子提取 + 去重 + 时间衰减注入）、Persom（证据保留、习惯判定、可纠正）、Voyager（技能库：验证成功的流程沉淀为可复用 skill——程序记忆的先声）；**零件参照**（`docs/RESEARCH.md` §4）：Inno Agent（L1 上下文包注入、持久事实走工具写入）、Study Senpai（候选记忆审核队列、SM-2 复习算法）、昔涟（遗忘曲线衰减参数）。

**风险**：提取质量差导致记忆库污染。对策：`inferred` 结果留 `candidate`；`user_stated` 直接陈述可自动 active，但必须有 user 事件 `source_ref`；`inferred` `fact` / `event` 需 ≥2 个不同 `session_ref`，`inferred` `preference` / `procedure` 只能人工确认；低价值候选 30 天自动归档；拒绝 / 取代写 tombstone；敏感内容标 `sensitive`、只本地；周报只列异常。

## M3 · 主动性 v1（~3 周）

**目标**：它会看时机来找我；内容情报站作为首个主动场景。

- [ ] `proactive-scheduler` / `timing`：cron、持久化、补偿、窗口 / 免打扰 / 上限、CLI/Web inbox、badcase；设计见 [`modules/proactive.md`](modules/proactive.md)。M3-0 核心完成（2026-12-08）：schema v8、30s tick、5 triggers、频率 / 过期 / pause、`proactive.*` RPC、`marvis inbox` CLI；M3-1 已接入早晚两个内容方（`morning_plan` / `evening_review`），Web inbox UI 待后续，待过手
- [ ] `coach-dispatch`：每日 ≤3 / 1 要事、估时 + 预写障碍、三对照；设计见 [`modules/coach-dispatch.md`](modules/coach-dispatch.md)。M3-1 确定性核心完成（2026-12-08）：schema v9、池子 / 生成 / 状态机 / 三对照 / carryover / stats、`dispatch.*` RPC、`marvis dispatch` CLI、早晚内容方；自然语言 dump 解析与模型分类延后 M3-1b，待过手
- [ ] `coach-review`：周检六步、归因三查、拖延分诊、阈值判效、时间四分类、错题本；设计见 [`modules/coach-review.md`](modules/coach-review.md)。M3-2 确定性核心完成（2026-12-08）：schema v10、周窗口 / prepare 快照 / 状态机 / 六步 close 校验、错题本去重、`review.*` RPC、`marvis review` CLI、`weekly_review` 内容方；独立 review 无 Blocker / Major，5 条 Minor 已修复；模型叙事与自动归因延后 M3-2b，待过手
- [ ] `coach-diagnose`：issue 生命周期、AQAL、方案 ≥5、跟进；设计见 [`modules/coach-diagnose.md`](modules/coach-diagnose.md)。M3-3 确定性核心完成（2026-12-08）：schema v11、创建 / 去重 / 生命周期 / AQAL / 方案池 / 实验 / 五种跟进、`issue.*` RPC、`marvis issue` CLI、`issue.schedule` 进派单、due / stats；独立 review 1 Major（同一 issue 每天最多 1 条派单）+ 4 Minor 已修复，模型叙事与自动诊断延后 M3-3b，待过手
- [ ] agent eval seed：`dispatch` / `review_attribution` 10–20 case + 手动 gate
- [ ] 内容情报站管线 + 选稿纪律（必须引用当前障碍，否则不推）

**验收**：① 连续 2 周计划/复盘在 CLI/Web inbox 出现并被读到；② 采纳率有数；③ 时机 badcase ≥5 条且有一轮改进；④ `dispatch` / `review_attribution` seed eval 有基线。

**教材**：iaieye about 页（管线全长）、Persom（不打扰原则）、`METHODS.md` §1.1/1.2/1.4（coach 行为规则的出处原文，实现前复读）。

**风险**：日报变成又一个信息噪音。对策：选稿必须引用记忆层（「因为你最近在准备 X」），否则宁可不推。

## M4 · 评测面板（~2 周）

**目标**：所有指标汇聚一处，简历数字的产线。

- [ ] `eval/traces`：JSONL 轨迹 → SQLite/Turso → 查询面板（每次调用 model/tokens/latency/工具序列）
- [ ] 指标落地：闭环数 + 问题存活时间 + 派单命中率 + 断点密度（正本 §8 前四项）+ 记忆命中率 + A/B 结果
- [ ] 3 个 agent eval 全量（30+ case）+ regression gate；P0/P1 badcase 变异自证
- [ ] BadCase 归因 → 回流工作流（深信服简历写法的自己的版本）
- [ ] release 口径文件：每个指标的口径随版本钉死，防口径漂移

**验收**：面板连续 2 周出数；每个指标都能讲出「口径是什么、现在多少、说明什么」；agent eval gate 能拦住一次真实回归。

**教材**：RuleArena 知识页（判定器独立、成对陈述强弱项）、raw/sloved 里的大厂评测十篇（阿里/腾讯/美团图灵/孙敦灿/得物）。

---

## 风险登记册

| 风险 | 等级 | 对策 |
|---|---|---|
| 烂尾（最大风险：三分钟热度） | 高 | 每个里程碑必须可演示；M0 两周内必须自己用起来；never miss twice |
| 记忆层做成黑盒，失去主讲点 | 中 | 可解释是硬需求：CLI 可翻看可编辑；每条记忆带 source_ref |
| 模型 API 成本失控 | 中 | P7 三重预算 + 每日用量汇总 + 账单告警 |
| 学业/求职挤占（春招窗口） | 中 | 里程碑可整周暂停，事件日志保恢复；项目本身就是求职资产，不冲突 |
| 过度设计（GPT 式补丁扩散） | 中 | Lauren Tan 三件套：lint 固化纠正、禁 99% 注释、代码库即教材保持干净 |
| coach 规则写成「agent 灌鸡汤」 | 中 | P11：规则代码化（拒收/格式/上限是 schema 校验不是劝说）；人格层只留语气（`METHODS.md` §3） |

## 每周节奏（建议，非军规）

- 开发块：按里程碑任务清单推进，每个任务最小原子化交付（单 commit + 测试）
- 教材块：≤30min/天，读当前里程碑对应的教材，笔记落 `E:\notes\Marvis\projects\MarvisAgent\链路学习\`
- 复盘块：每周末 30 分钟——本周演示了什么、指标动了没、badcase 有没有回流
