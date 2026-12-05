# TASK-2026-12-02 M2-2 记忆抽取

> 状态（2026-12-02）：切片 1–3 完成（切片 2 为 AI 初稿）。schema v4 / 事件切片 / 抽取核心 / 触发接线（`memory.extract` RPC、CLI `memory extract`、`session.archive` 后台触发、启动补跑）已实现，`verify:full` PASS（47 files / 458 tests）；**抽取核心仍待主人逐行过手**。真实模型调用 / 真实 gateway + CLI E2E NOT RUN。
> 设计依据：[`../modules/memory-extract.md`](../modules/memory-extract.md) v0.3；转正策略见 [`../modules/memory-store.md`](../modules/memory-store.md)。

## 目标

从 dsh 会话事件生成记忆 + evidence，交给 `memory-store` 按 A/B/C/D 转正策略决定状态；实现三种触发：`session_end`、`manual`、`catch_up`。

## 非目标

- 不做逐轮抽取、向量去重 / 聚类、自动实体图谱、批量导入（v1.x）。
- 不做 Web 记忆面板、周报 / 对话内确认 UI。
- 不做 `memory-inject`（M2-3）。
- 不改 store 的转正策略；extractor 只写 `create` / `addEvidence`。

## 已拍板决策

| # | 决策 | 选择 |
|---|---|---|
| 1 | `source_ref` 格式 | `<session_id>:<seq>`；dsh 事件没有独立 id，`seq` 在单个会话日志内稳定且可回溯 |
| 2 | 输入切片 | 默认只送 `user/message`（`source.kind='user'`）与 `assistant/message` 文本块；`runtime-context` 与 tool 结果不送（2026-12-02 主人确认；降噪 + 缩小敏感面） |
| 3 | 抽取模型 | 复用会话同一 OpenAI-compatible 供应商；适配器接口注入，测试用 fake；默认 `opencode-go` 端点，env 可覆盖；未配置 key 时抽取不可用 |
| 4 | scope | 调用方传入，默认 `user:owner`；模型输出里没有 scope |
| 5 | run 表 | schema v4 `memory_extract_runs`；run id `mex-<uuid>`；成本未知写 `NULL`；skipped 只存原因代码 |
| 6 | 失败语义 | 模型连续失败 → `failed`，不写任何记忆；单条校验失败只丢该条并记 `skipped` 原因 |
| 7 | 触发接线 | `session.archive` + `memory.extract` RPC / CLI 手动 + 启动补跑（切片 3） |
| 8 | 去重 | 同次调用（2026-12-02 主人确认）：prompt 带同 scope 最近 30 条 active + candidate，模型输出 `action=create|merge|supersede` + `target_memory_id` |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | schema v4 | must | v3 库重开 → 出现 `memory_extract_runs`；非法 trigger / status 被 CHECK 拒绝；重复迁移幂等 | 单测 |
| R2 | 读取会话日志 | must | 已知 session id → 返回事件序列；未知 id → `SessionLogNotFoundError`；非法 id 拒绝 | 单测 |
| R3 | 事件切片 | must | `from_seq` / `to_seq` 闭区间；无 `seq` 的记录（session 头等）排除；坏 JSON 行跳过 | 单测 |
| R4 | transcript | must | 只收 user 亲口消息 + assistant 文本；`runtime-context`、tool 结果排除；每条带 `sourceRef` | 单测 |
| R5 | 抽取输出校验 | must | 枚举 / 长度 / `source_event_ids` 必须存在于切片；坏条目丢弃并记 `skipped` | 单测（fake 模型） |
| R6 | `user_stated` 证据 | must | 至少一个 `source_event_ids` 指向 role=user 事件；否则降级 `inferred` 或丢弃 | 单测 |
| R7 | tombstone 预检 | must | 命中 live rejection → `skipped(rejected_value)`，不建候选 | 单测 |
| R8 | 去重 / 冲突 | must | 同值 → `addEvidence`；冲突 → 新 candidate + `supersedes_id`；不确定 → candidate | 单测 |
| R9 | run 生命周期 | must | `running` → `completed` / `failed` / `skipped`；计数正确；`cost_usd` 未知为 `NULL` | 单测 |
| R10 | 三种触发 | must | `session.archive`、`memory.extract` RPC / CLI、启动补跑都能触发；重复跑不重复写 evidence | 单测 + 手工 |
| R11 | 敏感 | must | sensitive 内容标 `sensitive`、留 candidate；日志 / run.error 不含内容 | 单测 |
| R12 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 单写者不变：抽取只在 gateway 进程内运行；CLI / Web 只经 RPC 触发。
- extractor 不决定最终状态；`create` / `addEvidence` 由 store 按 origin / sensitivity / supersede 转正。
- 不写 `authority`；`user_stated` 派生 `user`，`inferred` 派生 `agent`。
- 模型输出只是候选；代码校验优先于 prompt（P3）。
- 敏感原文不进日志、不进 `memory_extract_runs.error`；run 表只存错误类型 / 摘要。
- `from_event_id` / `to_event_id` 落库后不可改；失败重试用新 run。

## 切片

| # | 切片 | 可独立验收的行为 | 状态 |
|---|---|---|---|
| 1 | 任务卡 + schema v4 + 事件切片读取 | R1–R4 | 完成 |
| 2 | 抽取核心：prompt / 模型适配器 / 校验 / 去重 / run 状态 | R5–R9、R11 | AI 初稿完成，待主人过手 |
| 3 | 触发接线：`memory.extract` RPC + CLI + `session.archive` + 启动补跑 | R10 | 完成（单测；真实模型手工 NOT RUN） |
| 4 | 文档 / 证据 / 独立 review 收口 | R12 | 待做 |

## 关键路径 / 人工过手

按 `AGENTS.md` 学习协议，M2-2 属于关键路径：

- **主人手写 / 重写**：抽取 prompt 与输出 schema（`EXTRACTION_SYSTEM_PROMPT`）、`validateCandidate`、`validateCandidates`、去重 / 冲突决策、`extractMemories` 主流程。
- AI 初稿已落在 `apps/gateway/src/memory-extract.ts`；主人逐行过手后才能标记切片完成。
- 切片 1（schema / 事件读取）是脚手架，主人 review 即可。

## 已知风险

| 风险 | 对策 |
|---|---|
| 抽取质量差污染记忆库 | `inferred` preference/procedure 只进 candidate；低价值 30 天归档；tombstone 阻止复活 |
| 会话日志含密钥 / 敏感内容 | 默认不送 tool 结果；校验丢弃明显密钥；run.error 不存内容 |
| 模型 JSON 不稳定 | 温度 0、严格 schema、最多重试 1 次；失败不写记忆 |
| 重复抽取 | evidence `source_ref` 唯一 + 先查 run / evidence |
| 成本失控 | 便宜模型、单次限量、`cost_usd` 记录；未知写 `NULL` |
| 启动补跑拖慢启动 | 后台跑、每次限量、不阻塞 server ready |

## 证据（2026-12-02）

```text
# 切片 1
pnpm exec vitest run apps/gateway/src/db.test.ts apps/gateway/src/memory-extract-events.test.ts
  → 2 files / 11 tests passed

pnpm verify:full
  → PASS：typecheck / lint / test (43 files / 420 tests) / build / smoke 全部 exit 0

# 切片 2（AI 初稿）
pnpm exec vitest run apps/gateway/src/memory-extract.test.ts apps/gateway/src/memory-extract-runs.test.ts apps/gateway/src/memory-extract-model.test.ts
  → 3 files / 23 tests passed

pnpm exec vitest run apps/gateway/src/memory-extract.test.ts apps/gateway/src/memory-extract-runs.test.ts apps/gateway/src/memory-extract-model.test.ts apps/gateway/src/memory-extract-events.test.ts
  → 4 files / 33 tests passed（含异常收口 / 脱敏占位符 / toSeq clamp）

pnpm verify:full
  → PASS：typecheck / lint / test (46 files / 446 tests) / build / smoke 全部 exit 0

# 切片 3（触发接线）
pnpm exec vitest run apps/gateway/src/memory-extract-service.test.ts apps/gateway/src/memory-rpc.test.ts apps/gateway/src/rpc.test.ts apps/cli/src/memory.test.ts
  → 4 files / 54 tests passed

pnpm verify:full
  → PASS：typecheck / lint / test (47 files / 458 tests) / build / smoke 全部 exit 0
```

NOT RUN：
- 真实模型抽取（只用 fake model 验证 prompt / 校验 / 落库路径）。
- `memory.extract` RPC / CLI、session.archive 触发、启动补跑的真实模型手工链路（单测已覆盖接线）。
- 真实 gateway + CLI 手工 E2E。
- 抽取质量（准确率 / 误报 / procedure 从严）评估。

