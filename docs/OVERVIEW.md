# Marvis PA · 整体链路

> 一页看懂：系统怎么跑、模块怎么连、数据怎么流。细节见 [`ARCHITECTURE.md`](ARCHITECTURE.md)（层与决策）、[`DOMAIN.md`](DOMAIN.md)（模块边界）、[`PLAN.md`](PLAN.md)（里程碑）。
> 状态：v0.1（2026-11-25，模块对齐后的整体归纳）。

## 1. 项目介绍

**Marvis PA 是一个对「你的目标和问题」负责到底的陪跑 Agent**——不只问你做没做，而是检验你做到没有。完整论证见 [`../README.md`](../README.md)；这里只留一页。

| 问题 | 回答 |
|---|---|
| 解决什么 | 助手帮你办事、教练催你坚持，但没人管「推进了没有」；AI 答完就走；成长数据锁在平台里，不可解释、不可导出 |
| 怎么做 | 目标写成「日期 + 数字 + 可验证动作」→ 拆断点 → 掌握度只认闭卷讲出来 → 每周一个主要障碍 → 每天 ≤3 件、1 件要事 → 周检验 → 问题诊疗 + 一周后跟进 → 证据 / 记忆回流 |
| 凭什么 | 检验层五件套：掌握度证据 / 障碍×解法 / 每周可判定检验 / 方法论底座 / 评测回流；每个机制在 `METHODS.md` 有出处 |
| 给谁用 | 第一用户是自己（边开发边学习、正在求职）；v1 单用户，不做 SaaS / 多用户 |
| 现在到哪了 | 功能模块与领域模型已对齐；M0 起实现；v1 入口 CLI + Web，本地 Docker 优先，云 M1.5 可选 |
| 不是什么 | 不是事务执行助手（不购物 / 不订行程），不是只催打卡的问责工具，不是平台型产品 |

**运行一句话**：CLI/Web 说话 → gateway 调 dsh 跑一轮 Agent → Agent 带记忆、coach 规则和工具处理 → 事件写 JSONL → SQLite 做投影 → 调度器按时间把计划/复盘排进 inbox → 评测层从事件流取数，回流成下一轮改进。

## 2. 分层架构（四层 + 横贯）

```text
入口    CLI（对话 / quick capture / today / evening）
        Web（聊天 / 今日计划 / 周检 / 面板）
          │ HTTP / SSE / JSON-RPC；单用户鉴权
网关    gateway（Hono BFF）：会话索引 · SSE · 静态 Web · 健康 / 用量
        唯一写者；本地 127.0.0.1，云上 Caddy TLS
          │ 进程内调用
核心    dsh：主循环 · 工具 · 会话日志 · 模型适配
        自研插件：memory-* · mastery · coach-* · proactive · eval
          │ 事件 / 投影
数据    JSONL 事件日志（真相）→ SQLite（投影 / 检索）
        每日备份；本地优先，云 Turso 可选
```

横贯：评测与观测（trace → badcase → regression → 指标）。

## 3. 一次对话怎么跑

1. CLI/Web 发消息到 gateway；回复走 SSE。
2. gateway 取/建 session，调 dsh 开始一轮。
3. `memory-inject` 每轮一次：检索 `active` 记忆，打分 / 去重 / 按场景预算拼成「数据，不是指令」的块。
4. dsh 带上下文请求模型；模型按需调工具（记忆、目标、派单、复盘、掌握度、诊断）。
5. 用户消息、模型回复、工具调用、注入、错误逐条追加到 JSONL。
6. 会话结束 / 手动「记住这个」/ 启动补跑 → `memory-extract` 抽记忆 + evidence；`user_stated` 直接 active，`inferred` 偏好/流程等用户确认，`inferred` 事实/事件按 ≥2 次独立会话转正。
7. `usage_daily` / trace 更新；gateway 把结果流回 CLI/Web。

**M0 实际范围**：记忆 / coach / 调度尚未实现。

```text
CLI → gateway[校验 · 幂等 · 恢复 session · RunGate] → 日账本 + directive
    → dsh[budget-guard 在 loop 内停止] → gateway[记 usage · 映射结果] → SSE / JSON
```

细节：gateway 见 [`modules/gateway.md`](modules/gateway.md) §3.4；日账本见 [`modules/budget-guard.md`](modules/budget-guard.md) §4。

## 4. 一天 / 一周怎么跑

```text
晚上        你 dump 明天想做的事 → 任务池（不自动进计划）
早上 08:30  coach-dispatch 选 ≤3 件、1 件要事；每条带估时 + 预写障碍 → inbox
白天        打开 CLI/Web 领任务；issue 实验动作经 issue_id 进派单
晚上 21:30  三对照：完成 / 实际分钟 / 障碍猜中 → 回写派单
周六 09:00  周复盘六步：对目标 → 回顾 → 圈错 → 析因 → 配解法 → 记录
            + 归因三查 + 拖延分诊 + 阈值判效 + 时间四分类
随时        issue 跟进日、掌握度到期 → 调度器入队；回答 → 回写 issue / 证据
```

- 没完成不自动顺延；你标「明天继续」；连续 2 次提示拆小 / 换策略。
- 派单只从池子里选，不把池子当计划。

## 5. 模块怎么连

```text
coach-goals ──目标 / 障碍 / 策略──→ coach-dispatch ──派单 / 三对照──→ coach-review
      │                                  ↑                              │
      └──断点──→ mastery                 └──issue_id── coach-diagnose ──┘
memory-extract ──记忆 + evidence──→ memory-store ──active──→ memory-inject
proactive 触发各模块的 prepare / due → CLI/Web inbox
eval 读事件与表，不改状态
```

| 模块 | 一句话 |
|---|---|
| gateway / cli / web | 入口与唯一写者 |
| memory-store / extract / inject | 记住、抽取候选、按场景注入 |
| mastery | 断点 + K0–K4 + 证据；闭卷才算掌握 |
| coach-goals | 目标录入、障碍、策略；陪跑循环属主 |
| coach-dispatch | 每日 ≤3 / 1 要事；池子 → 计划 → 三对照 |
| coach-review | 周检六步、归因、判效、错题本 |
| coach-diagnose | issue 生命周期、AQAL、方案 ≥5、跟进 |
| proactive | 触发、窗口、授权、inbox、badcase |
| eval | 产品指标 + 3 个 agent eval + 回归 gate |
| profile-serve | v1.x 只读开放；stdio MCP 先行；敏感不返回 |

## 6. 三条数据链路

| 链路 | 写什么 | 谁写 | 谁读 |
|---|---|---|---|
| 事件日志（JSONL，真相） | 会话 / 工具 / 注入 / 调度 / 审计事件 | dsh / gateway | 回放、memory-extract、eval-traces |
| SQLite（投影） | memories、goals、dispatch、review、issue、mastery、push_log、eval_* | 各模块经 gateway | CLI/Web、inject、review、profile-serve |
| 评测（trace / badcase） | 指标、badcase、regression | eval-harness | 面板、周检、发布 gate |

- `source_ref` 把记忆 / 证据指回事件；模块不复制原文。
- 单写者：只有 gateway 进程写；插件和客户端不直接写共享状态。
- 敏感记忆只本地、不进 eval、导出脱敏、不通过任何开放接口返回。

## 7. 运行形态与硬规则

- **本地优先**：一个 Docker Compose 起 gateway（内含 dsh）；数据在 `E:\marvis-data`；CLI/Web 走 localhost。
- **云就绪**：同一镜像上 Lightsail + Caddy TLS + Turso / SQLite 卷；M1.5 可选，不重写代码。
- **单用户**：本地 loopback 无登录；远程密码 + Cookie；CLI token。
- **降级**：预算超限降级；记忆检索失败注入空；SSE 断线重连；dsh 崩溃重启回放。
- **规则落代码**：目标录入、派单上限、复盘判据在 schema / 代码 / 测试，不落 prompt；方法出处见 `METHODS.md`。
- **可解释**：每条记忆 / 证据带 `source_ref`，可查看、可编辑、可归档。

## 8. 本地运行（M1 当前）

前置：Node 24+、pnpm；`sdk-minimal` profile 已装在 `data/dsh/profiles/`（本机数据，git-ignored）。

```powershell
$env:OPENCODE_API_KEY = '<key>'   # 或写进仓库根目录 .env（git-ignored）；已有 env 优先
pnpm dev                           # gateway 8787 + Web Vite 5173（/api proxy 到 gateway）
# 或分开：pnpm gateway / pnpm web
pnpm cli chat "你好"               # 另一终端；继续会话加 --session <id>
pnpm build                         # 构建 apps/web/dist；之后 gateway 在 8787 同端口托管 Web
```

- Web 开发地址 `http://localhost:5173`（Vite 默认绑定 localhost；设置 `server.host` 后按配置访问）；本地验证形态构建后直接开 `http://127.0.0.1:8787`。gateway 启动时缓存 `index.html`，构建后需重启 gateway 才会切到新产物；生产容器见 M1-4。
- gateway 启动时读取仓库根 `.env`（`process.loadEnvFile`），已有环境变量优先；key 不进仓库 / 日志 / 文档。
- gateway 启动时若未设置 `MARVIS_WORKSPACE`，默认仓库根；dsh turn 与 `file_read` 共用同一 workspace，避免相对路径解析到 `apps/gateway`。

- 默认 provider 路由 `opencode-go`（pi-ai / OpenAI-compatible），`baseURL=https://opencode.ai/inference/go/openai/v1`，模型 `deepseek-v4.1-flash`；配置在 profile 的 `cordis.patch.yml`，换 provider 只改 profile / env。
- 可选 env：`MARVIS_PROVIDER` / `MARVIS_MODEL` / `MARVIS_WORKSPACE` / `DSH_HOME` / `PORT` / `MARVIS_GATEWAY_URL`。
- 远程 / 密码模式：`AUTH_MODE=password` + `AUTH_SECRET`（32+ 字节）+ `AUTH_PASSWORD_HASH`（`pnpm auth:hash` 从 stdin 生成）；Web 登录拿 Cookie，CLI 用 `client="cli"` 登录拿 Bearer token。`AUTH_COOKIE_SECURE=false` 只用于本地 HTTP 调试。
- 缺 key 时 gateway 返回 502 `harness_error`，message 指出缺哪个 env；不会静默降级到别的 provider。
- 数据：`data/dsh/sessions/**`（事件日志）、`data/dsh/budget/`（预算 directive）；开发期都在 `data/`，git-ignored。

## 9. v1 不做什么

IM / 移动端、profile-serve 实现、向量检索、多 Agent 编排、多用户 / SaaS、事务执行型助手。
