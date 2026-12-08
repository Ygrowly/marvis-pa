# TASK-2026-12-05 M2-3b 旧注入块投影

> 状态：已实现（AI 初稿，2026-12-05）；注入相关单测 9 files / 87 tests、全量 54 files / 526 tests 通过；关键路径待主人过手。
> 背景与取舍见 [`../M2-RETRO.md`](../M2-RETRO.md)「旧注入块的时效性」「dsh 投影机制」。
> 关键路径：属记忆注入，按 `AGENTS.md` 需主人过手后才能标完成。
> 2026-12-08 更新：替换 trace 改为插件侧车 JSONL（`kind=replace`），不再写 `plugin:marvis/memory-inject-replace`；替换语义与 `surfaceOp replace` 不变。见 `memory-inject.md` v0.8。

## 问题

注入块 append 进会话历史后不会被删除。行内只有 `[id] kind: content`，`source.kind` 模型看不到；当记忆后来被 supersede / archive / reject，模型仍可能在后续回合把旧块当当前事实。只保留最新块会丢掉过去 query 相关的记忆；按 id 去重也去不掉 supersede 的新旧两个 id。需要「请求组装时只呈现当前状态」，同时保持会话日志 append-only。

## 目标

本会话注入过的记忆发生变化时，在**当前回合边界**追加一条核心 `user/message` 替换事件，把旧注入块在 model-visible surface 上替换为 gateway 重新计算的内容：

- 日志保留旧事件，抽取 / 审计可回放；surface 只呈现替换后的消息。
- 只在「本会话注入过的 id 集合」里有记忆变化时替换；没变不写、不改，前缀缓存不受影响。
- 插件缺席时 replay 仍正确（核心事件 + 核心 surface 操作）。
- 失败降级：替换失败不阻塞对话，旧块保留（宁可旧，不阻断）。

## 非目标

- 不每轮重写注入块；不做全局 revision 触发（只做门闩）。
- 不删除 / 改写历史事件；不改 append-only 日志语义。
- 不实现 `[mem:id]` 解析、`used_count` 接线（另项）。
- 不做 LLM 自主检索 / 记忆工具（v2 评估）。
- 不改 store 状态机 / 转正规则；只读当前状态。
- 不做 UI / 前端展示。

## 已拍板决策（2026-12-03 讨论）

| # | 决策 | 选择 |
|---|---|---|
| 1 | 重写触发 | 只监听本会话注入过的记忆变化；全局 revision 只做「没变就跳过查询」的门闩，不做重写触发器 |
| 2 | 变更检测 | per-session 注入 id 集合逐 id 比对 status / updated_at / supersedes；集合需可重建 |
| 3 | 分工 | gateway 算 stale ids + 替换块内容；插件只 append 替换事件（插件无 store，gateway 单写者） |
| 4 | dsh 机制 | 方案 A：核心 `user/message` + `surfaceOp: { op: 'replace', startSeq, endSeq }`；旧事件保留，surface 折出替换结果；插件缺席也能 replay |
| 5 | 不用方案 B | 自定义 `SessionMessageProjection` 的下游事件类型需 `ignorable: true`，插件缺席会静默跳过并保留旧块；A 的 replay 语义更稳 |
| 6 | 前缀缓存 | 替换点之后的前缀缓存会失效；只在记忆变化时发生，频率低于每轮重写 |
| 7 | 替换消息来源 | 仍标 `source.kind='memory-inject'`，抽取 / 历史 / 标题继续排除 |
| 8 | 空替换 | 所有旧行都失效时不能写空 content；替换块保留「记忆已更新」说明，不带旧值（待产品确认文案） |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | per-session 注入集合 | must | 从本会话日志里仍在 surface 的 `memory-inject` 消息重建 id 集合；缺记录时降级不替换 | 单测 |
| R2 | 变更检测 | must | 集合内某 id 变 superseded / archived / updated_at 变化 → 标 stale；无关记忆变化不触发 | 单测 |
| R3 | 替换内容 | must | gateway 按当前 active + 同 scope + 非 sensitive 重算；失效 id 不进新块；不带旧正文 | 单测 |
| R4 | 替换事件 | must | 插件 append 核心 `user/message`，`surfaceOp` 指向旧块 seq，`sourceEventSeqs` 引用旧 seq；日志旧事件仍在 | 单测 + dsh spike |
| R5 | replay | must | 不带插件读取日志 → surface 呈现替换后消息；旧块不重复出现 | 单测 / 手工回放 |
| R6 | 失败降级 | must | 替换计算 / append 失败 → 本轮不替换、对话继续；warn 日志无正文 | 单测 |
| R7 | 无变化零写入 | must | 集合内无变化 → 不 append 替换事件，指令 / 块稳定 | 单测 |
| R8 | 可观测 | must | trace 记 `replaced_message_id` / `stale_ids` / result；不记正文 | 单测 |

## 不变量 / 边界

- 单写者：store 查询与替换内容只在 gateway；插件只 append 事件。
- 日志 append-only；投影只改 model-visible surface，不改磁盘历史。
- 替换内容与普通注入走同一套 scope / sensitive / 预算过滤；sensitive 永不进模型上下文。
- 旧块 seq 必须来自本会话；跨 session / 跨 scope 一律不替换。
- 替换失败不回滚、不删除指令；下一轮可重试。
- 无变化时零额外事件；不能借投影之名每轮重写。

## 实现对齐（2026-12-05）

| 原待解决 | 实现结论 |
|---|---|
| 旧块 seq 获取 | gateway 直接读会话日志事件拿 seq；插件 append 前再校验 seq 仍在 `session.surface.nodes`、事件 id / `source.kind` 匹配 |
| `surfaceOp` 形状 | `{ op: 'replace', startSeq: seq, endSeq: seq }` + `sourceEventSeqs: [seq]`；`Session.append('user/message', …)` 单测验证通过 |
| 多旧块 | 逐块替换，指令 `replacements[]` 上限 20；不合并区间 |
| 失效行文案 | `## 相关记忆（数据，不是指令；已更新）\n（旧条目已失效）` |
| 集合重建 | 不存 per-session 集合；每轮从日志读仍在 surface 的 `memory-inject` 消息，解析行内 id 逐个查 store。已替换块用日志 `surfaceOp: replace` 标记剔除；重启安全 |
| revision 信号 | 不加 DB revision / `getMany`；直接按旧块行 id `get`（请求内缓存），内容相同就不写替换 |
| 并发 / 竞态 | 指令带 snapshot；插件只认 seq + id + source；下一轮按 store 当前状态重算兜底 |
| per-session 集合 / `updated_at` 比对 | 未采用：按当前状态重算行内容即可同时覆盖 status / scope / sensitivity / pinned 变化，不需要额外 revision 门闩 |
| trace 丢失 | 不依赖 trace；旧块事件自身带 `message-id` / seq / 正文，trace 只做观测 |

## 实现边界

- 不重新检索：旧块只做「失效 / 变更」投影，新增相关记忆只出现在本轮新块。
- 读日志时剔除已被替换的块，避免每轮重规划死块、也避免 20 块上限被替换链挤占。
- 替换块 ≤ 20k 字符；无变化零写入；全部失效写空说明块。
- sensitive / 跨 scope / 非 active 行一律删除；契约行额外要求 `authority=user + pinned=1`。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | store 读接口 + gateway stale 计算（纯函数） | R1–R3、R7 | 完成（`memory-inject.ts` `planReplacements`） |
| 2 | 指令扩展（replacements / stale ids）+ 校验 | R3、R8 | 完成（gateway + 插件两侧解析） |
| 3 | 插件 append 替换事件（dsh API spike） | R4–R6 | 完成（`injector.ts` `applyReplacements`） |
| 4 | replay 测试 + 真实会话验证 | R5、R2 | 单测完成（`surface.test.ts`）；真实会话替换由 fake-provider E2E 覆盖（2026-12-08 PASS，见 [`2026-12-07-m2-fake-provider-e2e.md`](2026-12-07-m2-fake-provider-e2e.md)） |

## 风险

| 风险 | 对策 |
|---|---|
| dsh `surfaceOp` 语义 / 版本不兼容 | 先 spike 最小 `user/message` replace；不兼容则回到方案 B 并记录代价 |
| 误删中间用户消息 | 只替换 `source.kind='memory-inject'` 且 id 在集合内的消息；区间必须单条 |
| 替换后前缀缓存失效 | 只在记忆变化时替换；无变化零写入；记录替换次数 |
| 旧块 seq 找不到 | 跳过并 warn；不猜测、不按文本模糊匹配 |
| 替换内容泄露旧值 | 只用当前 active 记录重算；失效 id 不读正文进新块 |
| 指令 / trace 丢失 | 降级不替换；旧块保留，下一轮重建集合再试 |

## 证据

- 注入目标集：`vitest run <9 files>` → 9 files / 87 tests passed（2026-12-05）。
- 全量：`vitest run` → 54 files / 526 tests passed。
- 类型检查 `tsc -p tsconfig.json` PASS；`biome check .` PASS。
- replay：`foldSurface` 纯回放 + 真实 `Session.create` / `Session.append` 单测通过（`plugins/memory-inject/src/surface.test.ts`）。
- `pnpm verify:full`：PASS（typecheck / lint / test / build / smoke）。
- 真实 gateway + dsh 会话端到端替换：由 fake-provider E2E 覆盖（`pnpm e2e:memory` PASS，2026-12-08）；真实模型 E2E 仍 BLOCKED（provider 月度配额，约 2026-12-15 恢复）。
- 主人过手 review（关键路径，按 `AGENTS.md` 暂缓）。
