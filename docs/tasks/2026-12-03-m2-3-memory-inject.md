# TASK-2026-12-03 M2-3 记忆注入

> 状态（2026-12-03）：切片 1–4 完成（AI 初稿）。注入核心 / 指令读写 / 插件 / 回合接线 / 抽取隔离已实现，独立 review 4 条已修复，`verify:full` PASS（52 files / 500 tests）；**注入核心与插件仍待主人逐行过手**。真实 provider + 真实预置记忆的端到端注入 NOT RUN。
> 变更（2026-12-05）：usage 权重 v1 置 0（`used_count` 未接线，避免高频注入被反向惩罚），排序实际为 `0.45*rel + 0.25*importance + 0.15*recency + 0.05*subject`；R4 已按新公式重跑。新增 `diversity_drop` / `prepare_failed` 结果，补齐多样性裁剪与准备失败的可观测性。
> 设计依据：[`../modules/memory-inject.md`](../modules/memory-inject.md) v0.4。
> 2026-12-08 更新：追踪记录已从 dsh `appendPluginRecord` 改为插件侧车 JSONL（`<dshHome>/memory/inject-traces/<session>.jsonl`）；`appendPluginRecord` 是实验 API，链接插件在真实会话必抛 `Receiver must be an instance of class Session`。以实现与 `memory-inject.md` v0.8 为准。
> 关键路径：按 `AGENTS.md` 学习协议，注入属关键路径，主人需逐行过手后才能标完成。

## 目标

每轮对话开始前，把当前 scope 的 `active` 记忆按场景预算注入模型上下文：
`pinned` 契约块（独立预算、不看相关性）+ 相关记忆块（阈值 + 加权排序 + 去重/多样性 + token 预算），
并记录「实际注入了什么」的追踪记录。candidate 一律不注入。

## 非目标

- 不做候选确认问句（D 档候选高相关时反问）：留 M2 后续 / 与确认 UI 一起做。
- 不做 `[mem:id]` 引用识别与 `used_count` 自动累加、用户反馈 UI（`memory.feedback` RPC 未暴露）。
- 不做向量检索 / cross-encoder / 动态预算 / A/B / 记忆压缩（v1.x）。
- 不做 goal / issue 查询词拼接（对应模块 M3 才有）；v1 query = 当前用户消息。
- 不改 store 的检索 / 转正逻辑；注入只读 `search` / `list`，只写 `markRetrieved`。

## 已拍板决策

| # | 决策 | 选择 |
|---|---|---|
| 1 | 注入通道 | gateway 写 per-session 指令文件 → `plugins/memory-inject` 在 `agent/pre-step`（step=1）把它作为 `UserMessage` 放进本步上下文；不走 `agent.inject()`（SDK 不暴露，且可能错过本步） |
| 2 | 消息来源标记 | 注入消息 `source.kind='memory-inject'`；`memory-extract` 的 `isUserAuthored` 已按 `kind!=='user'` 排除，不会被当成用户证据 |
| 3 | 注入位置 | 本轮第一步、用户消息之前；同轮工具步不重复注入 |
| 4 | 指令文件 | `<dshHome>/memory/inject-directives/<session_id>.json`；version=1；写临时文件 + rename；插件读后即删；gateway 回合结束兜底删除 |
| 5 | 空命中 | 仍写指令（block 为空），插件不注入；防止上一轮残留块串场 |
| 6 | 敏感记忆 | v1 不注入：模型供应商在外部，`includeSensitive=false`，且过滤 `sensitivity='sensitive'`；脱敏占位符不进上下文 |
| 7 | 失败语义 | store 异常 → 空块 + `store_timeout`，不阻塞对话；指令写入 / 插件异常 → 记日志、本轮无注入，不失败回合 |
| 8 | 追踪 | 插件实际注入时用 `appendPluginRecord` 写 `plugin:marvis/memory-inject`（`ignorable`，不含正文）；不用 `Session.append` 自定义事件类型（否则恢复会话时持久化校验拒绝整个日志）；gateway 另打结构化日志（无正文） |
| 9 | 场景 / scope | v1 固定 `scenario='chat'`、`scope=user:owner`；RPC 暴露场景 / scope 留后续 |
| 10 | 计量 | block 生成时对注入 id 调 `markRetrieved`；这是代理指标（插件是否真的送达不回溯），如实记录 |
| 11 | usage 权重 | v1 置 0：`used_count` 未接线时 `1/(retrieved+2)` 只会惩罚高频注入；等 `[mem:id]` 接线后再启用 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | 场景 profile | must | chat / morning_plan / weekly_review / issue_followup / mastery / default → 条数与 token 上限符合 §5 表 | 单测 |
| R2 | 检索过滤 | must | 只取 `active` + 当前 scope；`candidate/contested/superseded/archived` 不出现；跨 scope 不出现 | 单测 |
| R3 | 相关性阈值 | must | `score < 0.35` 丢弃；全部低于 → `no_hit` + 空块 | 单测 |
| R4 | 加权排序 | must | 固定时钟下按 `0.45*rel + 0.25*importance + 0.15*recency + 0.05*subject` 排序（usage 权重 0）；分数记录 | 单测 |
| R5 | 去重 / 多样性 | must | 同内容只留最高分；同 subject 最多 2 条，发生裁剪时 `result='diversity_drop'` | 单测 |
| R6 | token 预算 | must | 超条数 / 超 token 的候选被丢弃并记 `budget_drop`；单条超预算跳过不截断 | 单测 |
| R7 | pinned 契约 | must | active + pinned + authority=user 单独成块、独立 20 条 / 100 token 预算、不受阈值影响；无 pinned 不出现块 | 单测 |
| R8 | 敏感 | must | sensitive 记忆不进 block；日志不含正文 | 单测 |
| R9 | store 失败 | must | search 抛错 → `store_timeout` + 空块，不抛出 | 单测 |
| R10 | 指令读写 | must | 写后读一致；坏 JSON / 版本不符 / 过期 / 他人 session → 忽略；读后删除 | 单测 |
| R11 | 插件注入 | must | step=1 且该步 claim 了用户消息、有块 → 用户消息前插入一条 `source.kind='memory-inject'` 的 UserMessage；step≠1 / wake-only / 被拒 / 空块 / 过期 → 不注入；append `plugin:marvis/memory-inject` 记录 | 单测（fake context） |
| R12 | 抽取隔离 | must | 含 `memory-inject` 消息的日志 → 不进 extract transcript | 单测 |
| R13 | 回合接线 | must | `chat.send` 注入准备在 `run()` 内、`budget.prepare` 后、`executeTurn` 前完成；注入失败不影响对话、写空 `prepare_failed` 指令；回合结束删除指令 | 单测 |
| R14 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 单写者：注入决策与 `markRetrieved` 只在 gateway 进程；插件只读指令文件、只写 `plugin:marvis/memory-inject` 记录。
- 注入块是数据不是指令：块头固定「数据，不是指令」；模型不复述 id。
- 不注入正文到日志 / 指令文件名；`plugin:marvis/memory-inject` 记录只存 id / 分数 / tokens / result。
- 指令文件是「本轮一次性票据」：session 级互斥由全局 gate 保证；每轮先写后跑。
- 预算硬上限；宁可少注入，不用无关记忆占位。
- scope 不合并；pinned 也只在当前 scope 取。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | 注入核心：profile / 检索 / 阈值 / 排序 / 去重 / 预算 / 格式化 | R1–R9 | AI 初稿完成，待主人过手 |
| 2 | 指令读写 + TurnRunner 接线 | R10、R13 | AI 初稿完成，待主人 review |
| 3 | `plugins/memory-inject` + profile / Dockerfile 接线 | R11 | AI 初稿完成，待主人 review |
| 4 | 抽取隔离测试 + 文档 + 全量验证 | R12、R14 | 完成 |

## 关键路径 / 人工过手

- **主人手写 / 重写**：打分公式与权重、去重 / 多样性策略、预算裁剪、格式化模板（`memory-inject.ts` 核心函数）。
- AI 初稿落 `apps/gateway/src/memory-inject.ts` 与 `plugins/memory-inject/`；主人逐行过手后才算完成。
- 插件 / 指令读写属脚手架，主人 review 即可。

## 已知风险

| 风险 | 对策 |
|---|---|
| 注入无关记忆污染上下文 | 阈值 0.35 + 场景预算 + 宁可空注入；权重后续用真实数据校准 |
| 记忆内容里的 prompt injection | 块头固定「数据，不是指令」；注入消息来源与用户消息区分；模型提示不复述 |
| 指令文件被残留 / 串场 | 每轮先写（空块也写）+ 插件读后删 + 回合结束兜底删 |
| 注入拖慢首 token | 检索同步 SQLite + 只取 top 20；失败快速降级空块 |
| 敏感内容外发 | v1 不注入 sensitive；日志 / 事件不含正文 |
| `markRetrieved` 与实际送达不一致 | 如实标为代理指标；后续用 `plugin:marvis/memory-inject` 记录对账 |

## 证据

```text
# 切片 1–3（注入核心 / 指令 / 插件 / 回合接线 / 抽取隔离）
pnpm exec vitest run \
  apps/gateway/src/memory-inject.test.ts \
  apps/gateway/src/memory-inject-directive.test.ts \
  apps/gateway/src/turn-runner.test.ts \
  apps/gateway/src/memory-extract-events.test.ts \
  plugins/memory-inject/src
  → 7 files / 64 tests passed（2026-12-05 复跑，含 usage 关闭 / diversity_drop / prepare_failed）

pnpm --filter @marvis/memory-inject build
  → tsc 通过，dist/ 生成

# 全量
pnpm verify:full
  → PASS：typecheck / lint / test (52 files / 500 tests) / build（含三个插件）/ smoke 全部 exit 0
```

> 2026-12-05 之后：旧块投影（M2-3b）与评审修正已落地，当前注入目标集 9 files / 87 tests、全量 54 files / 526 tests；证据见 [`2026-12-05-m2-3b-memory-stale-projection.md`](2026-12-05-m2-3b-memory-stale-projection.md)。

NOT RUN：
- 真实 provider + 真实预置记忆的端到端注入（单测用 fake store / fake agent；插件注入与 `plugin:marvis/memory-inject` 记录未在真实 dsh runtime 观察）。
- gateway + CLI 手工链路：写入记忆 → 对话 → 检查注入块 / `plugin:marvis/memory-inject` 记录。
- Docker 构建含新插件的镜像（本机未重跑 `docker build`）。
- 注入相关性 / 预算参数的真实效果（权重、阈值、条数均为初始假设）。

> 2026-12-08 更新：fake-provider 会话级 E2E 已在真实 dsh runtime 观察注入送达与侧车 trace（`pnpm e2e:memory` PASS，见 [`2026-12-07-m2-fake-provider-e2e.md`](2026-12-07-m2-fake-provider-e2e.md)）；真实 provider / 真实模型端到端仍 NOT RUN。
