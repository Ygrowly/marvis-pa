# AGENTS.md

> 跨工具（Claude Code / Codex / Cursor）的仓库约定，单一源。Claude 的补充规则放 `CLAUDE.md` 并 `@AGENTS.md` 导入。
> 现状：M0 骨架验收已过；M1-0 … M1-6 已合并（PR #1–#4，CI `verify` + `docker` 全绿）；M1 验收 ①③⑤ 通过，② CLI 通过 / Web 真实浏览器 NOT RUN，④ Tailscale/Caddy 按主人决定暂存至 M1.5（2026-11-30）。M2 已开工：M2-0 store 层 + M2-1 治理层完成（schema v3：scope / authority / pinned / rejected-value tombstone / append-only audit；`user_stated` 直接 active、`inferred` 偏好/流程人工确认、低价值候选 30 天归档；57 例 store/db 单测；M2-1b 已加 `memory.*` RPC + CLI 审核命令）；M2-0/M2-1/M2-1b 已随 PR #5 合并；M2-2 切片 1–3 完成（schema v4 `memory_extract_runs`、会话事件切片、抽取核心 AI 初稿、触发接线：同次调用去重 / 校验 / 模型适配器 / 异常收口 / `memory.extract` RPC / CLI / `session.archive` / 启动补跑），抽取核心待主人过手；M2-3 注入切片 1–4 完成（active + scope + 阈值 + 加权排序 + 场景预算 + 契约块、per-session 指令文件、`@marvis/memory-inject` 第一步 `agent/pre-step` 注入、侧车注入 trace、抽取隔离），注入核心待主人过手；M2-3b 旧块投影完成（gateway 读会话日志里仍在 surface 的旧块、按当前 store 状态重算替换内容，插件用核心 `user/message` + `surfaceOp replace` 改请求表面；54 files / 526 tests，`verify:full` PASS），待主人过手；M2-4 mastery 切片 1–4 已实现（schema v5 五张表 + 4 模板、profile clone/update、断点/关键点/题卷/证据、K0–K4 状态机、复检/contest/due/summary、`mastery.*` RPC + `marvis mastery` CLI、关键点建议 / 题卷生成 / 独立 judge / `check()`；60 files / 605 tests，`verify:full` PASS），mastery 真实模型 E2E 受 provider 月度配额阻塞（fake provider 链路已通）、状态机与 check 待主人过手；M2-5 coach-goals 已实现（schema v6：goals / obstacles / strategies；目标状态机、active 上限 3、全局唯一主障碍、策略同 goal 校验、`coach.*` RPC、`marvis coach` CLI、断点提议委托 mastery），独立 review 4 条 Minor 已修复，待主人过手；M2-6 eval seed 已实现（schema v7：eval_sets / eval_runs / badcases；`goal_entry` 12 条 / `memory_inject` 13 条 seed；确定性 runner 跑真实 `coach.*` RPC 与 `injectMemories`；`eval.ab` 比较 chat / morning_plan 预算；`eval.*` RPC + `marvis eval` CLI；gateway 启动幂等 seed；67 files / 653 tests，`verify:full` PASS；真实 gateway + CLI：goal_entry 12/12、memory_inject 13/13、A/B delta 0.094），独立 review 2 Major + 3 Minor 已修复；第二轮 review 2 Major（A/B pinned subject cap、`eval.run --scenario` 假失败）已修复并补回归测试，待主人过手；M2 closeout 修复（2026-12-06）：同 session 抽取进程内串行锁、eval seed 内容变化自动升版（67 files / 657 tests，`verify:full` PASS），待主人过手；2026-12-08：fake-provider 会话级 E2E `pnpm e2e:memory` PASS（真实 gateway + 真实 dsh + 真实 CLI；manual 抽取 / 注入送达 / 旧块替换 / session_end 抽取；`e2e:memory` 先构建插件再跑；70 files / 673 tests，`verify:full` PASS），并发现 `appendPluginRecord` 在真实会话抛模块实例 brand 错误、注入 trace 改插件侧车 JSONL；真实模型 E2E 仍 BLOCKED（配额约 2026-12-15 恢复）。M3 已开工：M3-0 proactive 调度器核心完成（schema v8：`push_authorizations` / `push_log`；gateway 进程内 30s tick；5 triggers；频率 / 过期 / pause / 敏感确认；授权窗口 / 星期过滤；`proactive.*` RPC + `marvis inbox` CLI；75 files / 730 tests，`verify:full` PASS），独立 review 3 Major 已修复，待主人过手；M3-1 coach-dispatch 确定性核心完成（schema v9：`dispatch_plans` / `dispatch_items`；池子 / 确定性生成 / 状态机 / 三对照 / carryover / stats；`dispatch.*` RPC + `marvis dispatch` CLI；早晚内容方；79 files / 773 tests，`verify:full` PASS），独立 review 1 Major（晚间 routine 名额排序）已修复并补集成测试，自然语言 dump 解析与模型分类留 M3-1b，待主人过手；M3-2 coach-review 确定性核心完成（schema v10：`reviews` / `mistakes`；最近完整周六→周五窗口、prepare 快照、draft/sent/in_progress/closed/skipped 状态机、六步 close 校验、阈值判效中间态 `due`、错题本 cause 归一化去重、`review.*` RPC + `marvis review` CLI、`weekly_review` 内容方；83 files / 813 tests，`verify:full` PASS；真实 gateway + CLI 走通 prepare/update/close/stats/错题去重/skip；修掉 M3-0 遗留的 `DEFAULT_PROACTIVE_TICK_MS` TDZ 启动 bug），独立 review 无 Blocker / Major，5 条 Minor（跨 type 去重口径、生效状态校验、obstacle id 类型、CLI get 文案、空字段覆盖）已修复并补回归，overdue 改为周一才开始，真实 gateway 复验 4074 / -32602 / 去重字段 / 重开守卫，模型叙事与自动归因留 M3-2b，待主人过手；M3-3 coach-diagnose 确定性核心完成（schema v11：`issues` / `issue_solutions`；标题去重 + 活动唯一索引、生命周期、jy-10/15 诊断、复杂 issue AQAL 四象限、方案池阈值、实验 / 五种跟进、`issue.*` RPC + `marvis issue` CLI、`issue.schedule` 经 dispatch 生成带 `issue_id` 的池子条目、due / stats；86 files / 837 tests，`verify:full` PASS；真实 gateway + CLI 走通去重 / AQAL 诊断 / 方案 / 实验 / schedule / continue / next_solution / resolved / dropped / due / stats，状态冲突 4088；独立 review 1 Major（dispatch 计划同一 issue 每天最多 1 条）+ 4 Minor（stats 本地日期、root_causes 校验、resolved 需本次新证据、估时上限）已修复并复验），模型叙事与自动诊断留 M3-3b，待主人过手。复盘见 `docs/M1-RETRO.md`；compaction 属 M2，未验证。

## 语言

- 默认中文回复；代码、命令、标识符、commit message 用英文。

## 文档地图与治理

| 文档 | 只负责 | 什么时候读 |
|---|---|---|
| `README.md` | 定位、问题、证据、边界 | 第一次了解项目 |
| `docs/OVERVIEW.md` | 一页链路、架构、运行方式 | 想看全局怎么跑 |
| `docs/ARCHITECTURE.md` | 分层、原则、关键技术决策 | 做架构 / 选型 |
| `docs/DOMAIN.md` | 模块索引、术语、跨模块不变量 | 查边界 / 术语 |
| `docs/modules/*.md` | 每个模块的边界、状态机、DDL、v1 范围 | 实现 / 改模块 |
| `docs/PLAN.md` | 里程碑、验收、风险 | 排期 / 验收 |
| `docs/METHODS.md` | 方法 → 机制 → 落点 | 设计评审 / 找依据 |
| `docs/RESEARCH.md` | 竞品事实与来源 | 对外论证 / 调研 |
| `docs/M<N>-RETRO.md` | 阶段复盘：模型、流程、原理、易错点、面试问答 | 阶段复习 / 记忆 / 面试 |
| `AGENTS.md` | 跨工具约定 + 学习协议 | 开工前 / 开发 / 复盘 |

- **一个事实只有一个家**：规范内容（DDL、状态机、算法、验收口径）只在 `modules/*.md` / `PLAN.md`；其它文档只摘要 + 链接。
- 机制说明优先用流程图 / 状态机 / 表格；文字只补边界、理由和例外。
- 新增文档前先问：能不能并进现有文档？不能才新建；删除优先于归档（git 历史保留）。
- 模块 schema / 状态机改动只改 `modules/*.md`，并在该文档变更记录留痕；跨模块规则进 `DOMAIN.md` 不变量。
- 顶层文档不写 DDL、模块内部算法、里程碑任务细节。
- 每个里程碑结束做一次文档治理：删过时、并重复、补断链。
- 改约定改本文件；`CLAUDE.md` 只放 Claude 补充内容。

## 工作方式

- 模块对齐一次一个：先讨论、后写文档、再实现；不一次性展开全部模块。
- 不引入未确认的框架 / 服务；新增依赖先说明理由与替代方案。
- 设计规则落 schema / 代码 / 测试，不落 prompt（P3）；每个机制必须能指认 `METHODS.md` 出处，否则标「假设，待验证」（P11）。
- 不过度设计：v1 范围外的东西写进「延后」，不提前实现。

## AI Coding 工作流

- 非平凡改动按全局 `ai-coding` skill：repo readiness → 任务卡（需求 × 验证条件）→ 环境先行 → 切片实现 → 验证 + 独立 review → 证据收口。
- 项目验证入口：`.agents/skills/marvis-verify/SKILL.md`；命令 `pnpm verify:fast` / `pnpm verify:full`。
- 学习 overlay 仍按本文件「学习协议」执行；它不改变通用工作流。

## 证据纪律

- 只报告实际执行的命令与真实输出；没跑就标 `NOT RUN` / `NOT VERIFIED`。
- 声称完成前跑验证（测试 / 构建 / 类型检查）；跑不了就明说。
- 数字必须说清口径（判定基准、样本量、是否控制变量）。

## 数据与安全

- 数据本地优先：开发期 `data/`（git-ignored），Docker 生产卷 `E:\marvis-data`（容器内 `/data`）。
- 敏感记忆（`sensitivity='sensitive'`）只本地；不进 eval；导出脱敏；不通过任何开放接口返回。
- 密钥 / token 不入库、不进日志、不进文档；外部动作（发给别人 / 新通道 / 敏感内容）先问再做。
- 单写者：gateway 进程唯一写者；插件与 CLI/Web 不直接写共享状态。

## 代码（M0 起）

- Node 24+ + pnpm monorepo：`plugins/*` + `apps/*` + `packages/*`。
- TypeScript 主，Go 辅（重部件）；`tsc` + `vitest` + `biome`。
- 一个任务一个 commit；commit message 写「为什么」。
- 关键路径（记忆提取/注入、掌握度状态机、coach 派单/复盘、调度器 tick、评测 runner）必须主人过手（见「学习协议」）。

## 学习协议

> 双重身份：产品 + 教材。代码是资产，理解才是简历。核心矛盾：AI 写码速度 >> 人理解速度；解法是把费曼判据落到工程流程。

### 三权分立

| 角色 | 干什么 |
|---|---|
| AI | 脚手架、初稿、解释、review、测试生成、文档排版 |
| 主人 | 设计决策、逐行过手、关键路径手写、最终验收（能讲出来） |
| 禁止 | 合并不理解的代码；让 AI 代做设计决策；跳过过手；面试点只记「AI 说的」 |

### 过手五步

1. **先说后做**：用自己的话讲清要干什么、边界、为什么；讲不出先回去看 `ARCHITECTURE.md` / `METHODS.md`。
2. **AI 初稿 → 逐行过**：不理解的行当场标记。
3. **标记清零**：AI 解释 → 主人复述 → 复述不清就手写该函数。
4. **关键路径手写**：记忆提取/注入、掌握度状态机、coach 派单/复盘、调度器 tick、评测 runner；dsh 地基不手写，但源码级挖掘（`apply(ctx)`、事件日志回放、工具注册、审批策略），并在阶段 RETRO 留「如果让我重造」。
5. **讲出来才算完**：为什么这么设计、取舍、踩了什么坑；讲不出不关闭。

### 阶段复盘与面试

每个阶段结束写 `docs/M<N>-RETRO.md`（学习与面试：模型、流程、原理、易错点、问答）。只记自己验证过的，二手标「二手，未验证」。

```text
## [阶段 / 模块名]（完成日期）
### 模型与流程（图 / 表优先）
### 为什么这样设计（取舍 + 代价）
### 易错点（真实踩过的）
### 面试问答（30 秒版 + 追问）
### 关联翻阅本
### 如果重造
```

### 提交与评审

- 小步提交：一个任务一个 commit；message 写「为什么」。
- 自检五问：能逐行讲吗？关键路径手写过吗？坑/取舍记了吗？有没有没要求也没看懂的代码？测试断言看懂了吗？
- 里程碑结束：假装面试官 code review，随机抽 3 个文件限时讲设计；讲不出的进下周学习单。

### 翻阅本 × 里程碑

| 里程碑 | 实践中巩固的翻阅本条目 |
|---|---|
| M0 | §06 一次请求流程、§05 Checkpoint、§02/04 上下文爆炸与压缩、§18–21 会话与界面、§73–80 Coding Agent 与 Harness |
| M1 | §48–54 模型路由/成本/可观测、§81–88 生产化平台与交付 |
| M2 | §03 摘要留什么、§41–47 上下文/Prompt/缓存、§65–72 RAG 与知识库 |
| M3 | §10–17 权限/工具/可靠性、§34–40 工具/MCP/互操作 |
| M4 | §27–33 评测/归因/回归 |

### 每周固定动作（30 分钟）

1. 能闭卷讲的部分 → 翻阅本标「会了」；
2. 讲不出 → 进下周学习单（积压 ≤5 条）；
3. 阶段 RETRO 补全（含面试问答）；
4. 项目指标 + 学习指标双复盘。

### 与学习法接口

过手协议 = jy-5 记动作不记观点 + 费曼；学习单积压上限 = jy-1 少而准；讲不出不关闭 = 不停留在不可判定状态；周复盘 = 两行制 + 1-3-7-14 复训。
