# TASK-2026-12-01 M2-1b 记忆 RPC + CLI 审核命令

> 状态（2026-12-01）：实现完成，`verify:full` PASS；独立 review 5 条已修复；真实 gateway + CLI 手工 E2E NOT RUN。

## 目标

1. gateway 暴露 `memory.*` JSON-RPC：读（list / get / search）与用户动作（confirm / reject / archive / forget / supersede / pin / unpin / update）。
2. CLI 增加 `marvis memory` 子命令，覆盖同一组动作；默认只读 `user:owner` scope。
3. 用户动作固定 `actor='user'`；客户端不能通过参数提权。
4. 敏感内容默认脱敏；显式 `include_sensitive` 才返回原文。
5. 错误码进 `packages/shared`，CLI 复用 `RpcError` 映射。

## 非目标

- 不做 Web 记忆面板（M2-4 / 后续）。
- 不做周报 / 对话内确认交互（M2-1b 之外）。
- 不做 rejections / audit 的独立 RPC（`memory.show` 暂不带审计；后续按需加）。
- 不做 `memory-extract` / `memory-inject`（M2-2 / M2-3）。
- 不做批量审核 / 模糊搜索重排 / 向量检索。

## 已拍板决策

| # | 决策 | 选择 |
|---|---|---|
| 1 | 方法名 | `memory.list` / `get` / `search` / `confirm` / `reject` / `archive` / `forget` / `supersede` / `pin` / `unpin` / `update` |
| 2 | 动作权限 | 所有 `memory.*` mutation 由 gateway 固定 `actor='user'`；`supersede` 同时 `confirmedByUser=true` |
| 3 | 敏感默认 | 读与 mutation 返回默认走 store 脱敏；`include_sensitive=true` 才返回原文（仅已认证 RPC） |
| 4 | 字段风格 | 响应 snake_case，与 `session.*` 一致；时间 ISO 字符串 |
| 5 | CLI 默认 | `memory list` 默认 `status=candidate`（审核队列）；`--status all` 看全部 |
| 6 | 取代 | 单独 `memory supersede <old_id> <new_id>`；不从 `confirm` 猜测 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | memory.list | must | 建 candidate + active → `memory.list {status:"candidate"}` 只返回 candidate；默认 scope user:owner；limit / offset 生效 | 单测 |
| R2 | memory.get | must | 已知 id → 返回 memory + evidence；未知 id → `memory_not_found`；sensitive 默认脱敏 | 单测 |
| R3 | memory.search | must | 中文 ≥3 字走 FTS；结果带 score；未知参数 / 坏 limit → `-32602` | 单测 |
| R4 | 用户审核动作 | must | confirm candidate → active + authority=user；reject → archived + tombstone；archive → archived 无 tombstone；forget → archived + tombstone | 单测 |
| R5 | supersede | must | 旧 active + 新 candidate（supersedes_id）→ 旧 superseded、新 active；旧值 tombstone；未知 id → not found | 单测 |
| R6 | pin / unpin | must | pin active → pinned=true + authority=user；unpin 恢复；agent 不可绕过（gateway 固定 user） | 单测 |
| R7 | update | must | 改 content / importance / sensitivity；坏值 → `-32602`；空 patch → `-32602` | 单测 |
| R8 | 错误映射 | must | not found / state / permission / rejected 分别映射到 4014 / 4092 / 4093 / 4094；store 缺失 → 4010 | 单测 |
| R9 | CLI | must | `memory list/search/show/confirm/reject/archive/forget/supersede/pin/unpin/update` 发对应 RPC；`--json` 原样输出；用法错误 exit 2 | 单测 |
| R10 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 单写者不变：CLI / Web 只经 gateway RPC；不直接打开 SQLite。
- `actor` 不是 RPC 参数；gateway 对 mutation 固定传 `'user'`，避免客户端提权。
- 敏感：默认脱敏；`include_sensitive` 只影响展示，不改变状态；不写日志。
- 响应不返回 `before_json` / `after_json` 审计快照（可能含敏感正文）。
- `memory.list` 不传 scope 时只用 `user:owner`；project / agent scope 必须显式 `scope_type` + `scope_id`。
- 参数手写校验，不新增依赖；枚举校验与 store 常量同源（从 `memory-store.ts` 导入）。
- 错误 message 不回显 content；只回 id / 状态描述。

## 切片

| # | 切片 | 可独立验收的行为 | commit |
|---|---|---|---|
| 1 | 任务卡 + gateway 文档口径 | 方法与验收有出处 | 本分支 |
| 2 | shared 错误码 + rpc.ts memory 分支 | R1–R8 | 本分支 |
| 3 | app / index 注入 store | gateway 启动时 memory RPC 可用；测试缺省 4010 | 本分支 |
| 4 | CLI commands + bin 解析 | R9 | 本分支 |
| 5 | 文档 / 证据收口 | R10 + 证据计数 | 本分支 |

## 关键路径 / 人工过手

- 本切片是记忆治理的入口层，不是提取 / 注入算法；主人需过目：`actor='user'` 固定点、敏感脱敏路径、错误映射、CLI 默认 scope。
- 记忆提取 / 注入仍按学习协议由主人手写（M2-2 / M2-3）。
- 未 commit；验证后由主人决定提交粒度。

## 已知风险

| 风险 | 对策 |
|---|---|
| RPC 暴露敏感原文 | 默认脱敏；`include_sensitive` 显式；仅已认证 RPC；不写日志 |
| CLI 误操作不可逆 | reject / forget / supersede 输出明确结果；依赖 store 的 tombstone / 状态守卫；后续可加 `--yes` 交互 |
| 方法多、参数校验重复 | 共用 `readMemoryId` / `readFilters` / `readMutationReason`；枚举从 store 常量导入 |
| replacement candidate 无法 confirm | 显式 `memory supersede`；`confirm` 保持 store 报错 |
| 分页不稳定 | 按 `updated_at DESC, created_at DESC`；暂不提供 cursor |

## 独立 review（2026-12-01）

| # | 问题 | 级别 | 处理 |
|---|---|---|---|
| 1 | mutation 读回不支持 `include_sensitive`，与决策 3 / 文档冲突；CLI 字段是死字段 | medium | action / update / supersede 都接受 `include_sensitive` 并透传 `memory.get`；CLI 动作支持 `--include-sensitive`；加单测 |
| 2 | 未知参数静默忽略，`memory.search` 吞掉 `offset`，与 R3 字面要求冲突 | medium | 每个方法加参数 key 白名单；未知 key / search `offset` → `-32602`；加单测 |
| 3 | 测试缺口：score 类型、list / mutation 脱敏、未知 key | low | 补 score 断言、list 与 confirm 的 `include_sensitive` 用例、未知 key 用例 |
| 4 | 文档不一致：PLAN 仍写 RPC / CLI 待做；gateway 把 pin 前置条件写成 active + authority=user | low | PLAN 改为「RPC / CLI 完成，extract / inject 待做」；gateway 改为「仅 active；pin 后 authority 升为 user」 |
| 5 | CLI `--offset` 无上限，超出 RPC 的 100000 后才由 gateway 报错 | low | CLI 同样限制 0..100000 |

> 剩余未覆盖：CLI 全部动作的端到端用例；可作为后续补测。

## 证据（2026-12-01）

```text
# 新增定向单测
pnpm exec vitest run apps/gateway/src/memory-rpc.test.ts apps/cli/src/memory.test.ts apps/gateway/src/app.test.ts
  → 3 files / 50 tests passed（memory RPC 11 + CLI 10 + app 2，其余既有）

# 全量
pnpm verify:full → PASS
  typecheck / lint / test (42 files / 412 tests) / build / smoke 全部 exit 0
```

NOT RUN：
- 真实 gateway + CLI 手工 E2E（只在单测里用 fake fetch 验证 RPC 参数与输出）。
- Web 记忆面板。
- 周报 / 对话内确认 UI。
- 敏感原文在真实终端下的展示检查。
