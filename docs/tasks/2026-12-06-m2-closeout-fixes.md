# TASK-2026-12-06 M2 closeout fixes

> 状态：已实现并通过独立 review（2026-12-06，无 Major；4 Minor + 3 Nit 已处理；2 条遗留见证据），待主人过手。目标：修两个已定位的 M2 正确性问题——同会话并发抽取会重复写候选、eval seed 改动后旧库永远停在旧版本。

## 目标

- 同一 session 的抽取串行化；`session_end` / `catch_up` 的续抽窗口在拿到会话锁之后再计算，避免两个触发读到同一个 `fromSeq`。
- eval seed 按内容判定版本：内容不变不建新版；内容变化自动建下一个版本，旧 run 仍 pin 旧版本。

## 非目标

- 不改 FTS 分数归一化 / 0.35 阈值的相对语义（需要主人拍板，另开任务）。
- 不改 mastery 复检「通过后从全部非 contested 证据重算」的语义。
- 不加 `eval.set_create` RPC / CLI；seed set 仍由代码维护。
- 不跑真实模型 E2E。

## 已拍板决策

| # | 决策 | 选择 |
|---|---|---|
| 1 | 并发锁位置 | `MemoryExtractService` 进程内 per-session 队列；gateway 单写者假设不变，不加 schema |
| 2 | 显式区间手动抽取 | 锁只负责串行；调用方传入的 `fromSeq` / `toSeq` 不被改写 |
| 3 | seed 版本判据 | 对 `cases` + `rubric` 做 canonical JSON 比较；相同跳过，不同 `createSet` 升一版 |
| 4 | seed set 所有权 | seed 名下的 set 由代码维护；自定义 set 用其它 name，避免和自动升版冲突 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | 并发抽取串行 | must | 同一 session 的 `session_end` 与 `catch_up` 重叠 → 只产生 1 条 run、1 条候选，模型只调 1 次 | 单测 |
| R2 | 续抽窗口在锁内重算 | must | 第二个隐式触发排队结束后重新读 last completed run → 无可抽内容时 skip，不重复写 | 单测 |
| R3 | 顺序触发不回退 | must | 既有 manual / catch-up / session_end 单测全过 | 既有单测 |
| R4 | seed 幂等 | must | 首次 seed 建 v1；同内容再次 seed 返回 created=0 | 单测 |
| R5 | seed 内容变化升版 | must | 改一条 case 后 seed → 新版本 v2；v1 内容保留；再次同内容 seed 返回 0 | 单测 |
| R6 | 全量不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量

- 锁只在 gateway 进程内；跨进程并发不在 v1 支持范围（单写者）。
- `eval_sets` 仍按 version append-only；已有 run 的 `set_version` 不被改写。
- seed 内容变化不静默覆盖历史版本。
- 抽取仍是 candidate + evidence；并发修复不改变转正规则。

## 证据

```text
$ pnpm verify:full
verify:full PASS
  typecheck  exit 0
  lint       177 files, exit 0
  test       67 files / 657 tests, exit 0
  build      exit 0
  smoke      exit 0

变异自证（抽取锁）：
  临时把 withSessionLock 改为直接执行 task
  → "serializes overlapping session_end and catch-up runs" 失败：
    expected model.calls length 1, got 2
  恢复锁后 20/20 目标测试 PASS（memory-extract-service + eval-runner）

独立 review（无 Major；4 Minor + 3 Nit）：
  - canonicalJson(undefined) 返回 undefined → 补 `?? 'null'`
  - 并发 eval.seed check-then-act → 模块级 seedQueue 串行 + 并发单测
  - catchUpSession 未校验 id 就用作 map key → 先校验，非法返回 failed
  - 测试缺口 → 补 key 顺序、仅 rubric 变化、排队期间新增事件三条用例
  - Nit：文档措辞 / test 命名 / 注释已顺手修正

遗留（如实记录）：
  - "recomputes the resume window for a queued catch-up" 变异敏感度弱：去掉锁后
    仍通过（release() 在 catch-up 计算窗口之前发生）。该用例只守「窗口在锁内
    重算」语义，锁本身的变异自证由重叠用例承担。
  - 显式手动区间不被改写只有代码保证，未补「同区间双触发」专项用例。
```

`NOT RUN`：真实模型抽取 E2E、跨进程并发（v1 单写者不支持）、`eval.set_create` RPC（非目标）。
