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

## 证据（2026-11-30 提交与 CI 首跑）

```text
命令：pnpm verify:full
退出码：0
摘要：typecheck 3.0s / lint 2.5s / test 6.1s / build 1.3s / smoke 0.9s
测试：34 files / 308 tests passed
smoke：health 200；sse ready, message.done, turn.end；replay true；sessions 1
Node：pnpm exec node -v = v24.22.3（与 ci.yml / package.json engines 一致）
```

CI（首个 push：`e54a35a`）：

```text
run 46342444919 → success
2026-11-30T02:41:34Z → 02:42:05Z（约 31s；verify job 29s）
已知告警：checkout@v4 / setup-node@v4 / pnpm-action-setup@v4 仍以 Node 20 为目标，
GitHub 已强制其运行在 Node 24；不影响结论，后续可升级 action 版本。
```

真实 provider 端到端（2026-11-30，隔离 data / DB / workspace，复制 dsh profiles；端口 8896；测试数据已清理）：

```text
health 200
chat "Reply with exactly: LINK OK"                      → LINK OK, exit 0
sessions                                                 → 1 条
history                                                  → 2 条消息，last_seq 12
重启 gateway                                             → health 200
history                                                  → 仍 2 条消息（JSONL 持久化）
同会话 chat "What did I ask you to reply...?"            → 正确复述 LINK OK, exit 0
history                                                  → 4 条消息，last_seq 22
GET /                                                    → 200, 451 bytes, 含 id="root" 与 /assets/index-
```

NOT RUN：浏览器 UI 自动化（无 Playwright）；取消本轮 E2E；密码模式登录 E2E；GitHub branch protection 配置；standalone pnpm（非 corepack / action-setup 场景）。

## Review findings

| 严重度 | 需求 | 失败场景 | 处理 |
|---|---|---|---|
| Major | R4 | skill 写 Web 地址 `127.0.0.1:5173`，实际 Vite 默认绑定 localhost；本机 127.0.0.1 连不上 | 已改为 `localhost:5173`，并在 OVERVIEW 同步 |
| Minor | R4 | skill 写登录入口 `/login`，实际无路由，未登录时任意 URL 渲染登录页 | 已改为「未登录时任意 URL 渲染登录页；登录后 URL 不变」 |
| Minor | R4 | skill 的「M0 实际范围」已含 M1 的 auth / archive / resume | 已改为「当前实际范围（M1 进行中）」 |
| Minor | R3 | CI 只配 main push + PR，当前分支 push 不触发 | 已改为所有 push + PR；branch protection 仍需在 GitHub 配置，未验证 |
| Minor | R4 | 新克隆的机器上 Claude Code 不会自动发现 `.agents/skills/marvis-verify`；需要本机 `.claude/skills` 链接 | 本机已建 junction；其他机器按 `AGENTS.md` 指针直接读文件，或手动建链接 |
| Major（条件性） | R1 / R2 | `verify.ts` 假定 `npm_execpath` 是 JS；standalone pnpm 的原生可执行路径用 `node` 启动会失败 | 已区分 JS / 原生 / cmd 三类；CI 与 corepack 场景已验证，standalone `NOT VERIFIED` |
| Minor | R4 | skill 的 SSE 清单漏 `step.start` / `step.end`；`409 session_busy` 实为 JSON-RPC `4090` + HTTP 200；`session.history` 返回 200 不等于成功 | 已补事件、改错误码表述、改为检查结果字段，并链接 `docs/modules/gateway.md` |
| Minor | R1 / R2 | `verify.ts` 用 `process.exit` 可能截断 summary；smoke 命令与 `package.json` 重复定义 | 已改 `process.exitCode` + `break`；verify 改为调用 `pnpm smoke` |
| Minor | R2 | smoke 的 `createApp` 在 try 外，早期失败会泄漏临时目录；SSE reader 未 catch | 已把 `createApp` 移入 try/finally；SSE reader 暴露 `cancel()` 并在 finally 调用；`frames` 加 catch |
| Nit | R3 | CI actions 未 pin SHA、未声明 permissions | 已加 `permissions: contents: read`；SHA pin 未做（无仓库标准） |
| Minor | R2 | 二次复核：smoke 早期断言失败时，SSE reader 仍等 5s 超时才退出 | 已暴露 `cancel()` 并在 finally 调用，立即解除挂起读 |
| Minor | R2 | 二次复核：`sessions.close()` 抛出会跳过临时目录清理 | `close` 改为嵌套 try/finally，`rmSync` 始终执行 |
| Minor | R4 | 二次复核：skill 写取消后「状态变为 cancelled」，实际 phase 回 `idle`，只显示「本轮已取消」 | 已改为 `turn.end(status=cancelled)` + phase 回到 idle |
| Major | R4 | 端到端复验：skill 让把 `DSH_HOME` 设为新的空目录；缺少 `profiles/sdk-minimal/cordis.patch.yml`，真实 provider 报 `no adapter registered for provider "opencode-go"` | 已补 profiles 复制步骤、数据位置说明和故障表；复制后对话 / 重启 / 上下文复验通过 |

二轴独立 review 已执行：Spec reviewer 无 Blocker；Standards reviewer 两轮均无 Blocker / Major，第一轮 1 个条件性 Major、4 个 Minor、1 个 Nit，第二轮 3 个 Minor、1 个 Nit（SHA pin，保留）。修复后的二次独立复核：已完成。端到端复验另发现 1 个 R4 Major（隔离 DSH_HOME 丢 profile），已修复并复验。

## 复盘

本次的人工纠正主要是命令可移植性：Windows 下 `spawnSync('pnpm.cmd')` 不生效，改用 `npm_execpath` + `process.execPath` 兜底。已编码进 `scripts/verify.ts`，不靠记忆。

