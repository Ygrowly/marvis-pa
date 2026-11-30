# TASK-2026-11-30 agent-ready

## 目标

让 marvis-pa 达到最小 agent-ready：一条命令跑完全部检查，CI 红灯阻止合并，项目验证 skill 能指导 agent 启动真实应用并取证。

## 非目标

- 不做新功能（备份 / Docker / 可观测 / eval 都不在本次）。
- 不上真实 provider 的自动 smoke（需要 key，放手动验证）。
- 不引入 Playwright / 新依赖。
- 不复制 `docs/` 里的架构 / 模块内容。

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | `pnpm verify:fast` 串起 typecheck + lint + test | must | 仓库根执行 `pnpm verify:fast` → 退出码 0，输出三段耗时 | 命令输出 |
| R2 | `pnpm verify:full` 追加 build + in-process smoke | must | 执行 `pnpm verify:full` → 退出码 0；smoke 输出 health / turn / sse / replay / sessions | 命令输出 |
| R3 | CI 在 push / PR 跑 `verify:full` | must | `.github/workflows/ci.yml` 存在；本地 `verify:full` 通过；CI 首跑状态另行记录 | 文件 + 本地输出；CI 首跑 `NOT RUN` |
| R4 | 项目验证 skill 可指导 agent 启动真实应用 | must | `.agents/skills/marvis-verify/SKILL.md` 含启动命令、env、API / CLI / Web 主流程、证据格式、常见故障 | 文件内容 |
| R5 | `AGENTS.md` 指向通用 skill 与项目验证 skill，不复制正文 | must | `AGENTS.md` 有「AI Coding 工作流」小节；只含 3 条指针；无大段流程复制 | 文件内容 |

## 不变量 / 边界

- 不改变 gateway / CLI / Web 的行为。
- 不引入新运行时依赖；scripts 用已有 `tsx`。
- smoke 不访问网络、不需要 `OPENCODE_API_KEY`。
- CI 与本地跑同一条命令。
- 不删除 / 改写现有测试。

## 切片

| # | 切片 | 可独立验收的行为 | 依赖 | commit |
|---|---|---|---|---|
| 1 | `scripts/verify.ts` + package scripts + tsconfig include | `pnpm verify:fast` 可跑 | - | 本 commit |
| 2 | `scripts/smoke.ts` | `pnpm smoke` 输出 `smoke: ok` | 1 | 本 commit |
| 3 | `.github/workflows/ci.yml` | 文件存在；本地 `verify:full` 通过 | 1, 2 | 本 commit |
| 4 | `.agents/skills/marvis-verify/SKILL.md` + `AGENTS.md` 指针 | skill 可读；AGENTS 小节存在 | - | 本 commit |
| 5 | 全量验证 + 证据 | `pnpm verify:full` 退出 0 | 1–4 | 本 commit |

## 关键路径 / 人工过手

- 本次是工具 / 流程改动，不涉及记忆、掌握度、coach、调度、评测等关键路径。
- 主人需过目：`scripts/smoke.ts` 的断言是否真的证明了主流程；`ci.yml` 的 Node / pnpm 版本是否与本地一致。

## 证据

```text
命令：pnpm verify:fast
退出码：0
摘要：typecheck 2.8s / lint 1.3s / test 32.5s；Test Files 34 passed，Tests 308 passed

命令：pnpm verify:full
退出码：0
摘要：typecheck 2.4s / lint 0.9s / test 5.7s / build 1.5s / smoke 0.9s
smoke：health 200；turn turn-18730579-cf29-42b5-8420-bafe6c9cb00b；
       sse ready, message.done, turn.end；replay true；sessions 1

命令：node install.mjs --global（skill 仓库）
退出码：0
摘要：~/.agents/skills/ai-coding 与 ~/.claude/skills/ai-coding 链接创建

命令：Start-Process pnpm gateway（PORT=8799，临时 MARVIS_DATA_DIR / DSH_HOME，已 build 的 web）
输出：health 200 {"ok":true,"service":"marvis-gateway","version":"0.0.0","db":"ok"}
      web 200 bytes=451
清理：首次 Stop-Process 只杀了父进程，tsx watch 残留；按端口/进程树二次清理后确认无监听。
      该教训已写进 marvis-verify 的「清理」小节。

NOT RUN：CI 首跑（未 push / 未开 PR）
NOT RUN：真实 provider 联调（未用 key；smoke 用 fake harness）
NOT RUN：独立 review 子 agent（被中断；以下为自查）
```

## Review findings

| 严重度 | 需求 | 失败场景 | 处理 |
|---|---|---|---|
| Minor | R4 | 新克隆的机器上 Claude Code 不会自动发现 `.agents/skills/marvis-verify`；需要本机 `.claude/skills` 链接 | 本机已建 junction；其他机器按 `AGENTS.md` 指针直接读文件，或手动建链接 |
| Minor | R3 | CI 只配了 `main` push + PR；当前分支直接 push 不会触发 | 标准做法；开 PR 或合并到 main 后首跑，状态记 `NOT RUN` |

自查结论：未发现 Blocker / Major。独立 review 未完成，不能声称「已通过独立评审」。

## 复盘

本次的人工纠正主要是命令可移植性：Windows 下 `spawnSync('pnpm.cmd')` 不生效，改用 `npm_execpath` + `process.execPath` 兜底。已编码进 `scripts/verify.ts`，不靠记忆。

## 提交前复验（2026-11-30）

```text
命令：pnpm verify:full
退出码：0
摘要：typecheck 2.6s / lint 1.9s / test 6.3s / build 2.0s / smoke 1.3s
测试：34 files / 308 tests passed
smoke：health 200；sse ready, message.done, turn.end；replay true；sessions 1
NOT RUN：CI 首跑；真实 provider 联调；独立 review
```

