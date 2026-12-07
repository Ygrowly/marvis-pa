---
name: marvis-verify
description: 启动并验证 Marvis PA：gateway / CLI / Web 主流程、SSE、JSONL、SQLite、常见故障与证据格式。
---

# Marvis PA Verify

> 项目验证 skill。通用工作流见全局 `ai-coding`；本文件只写 Marvis PA 的具体启动、主流程、证据和故障。

## 1. 启动

```powershell
# 仓库根目录
pnpm install
$env:OPENCODE_API_KEY = '<key>'   # 或写进仓库根 .env；已有 env 优先
pnpm dev                           # gateway 8787 + Web Vite 5173
# 或分开
pnpm gateway                       # 只起 gateway
pnpm web                           # 只起 Web（/api 代理到 8787）
```

- Web 开发地址：`http://localhost:5173`（Vite 默认绑定 localhost；若显式设置 `server.host`，按配置访问）
- 构建后：`pnpm build` → 重启 gateway → `http://127.0.0.1:8787`（gateway 启动时缓存 `index.html`）
- CLI：`pnpm cli chat "你好"`；首次可能需要 `pnpm cli login`
- 健康检查：`pnpm cli health` 或 `curl.exe http://127.0.0.1:8787/api/v1/health`

### 必需 / 常用 env

| 变量 | 作用 |
|---|---|
| `OPENCODE_API_KEY` | 默认 provider 的 key；缺失时 gateway 返回 502 `harness_error` |
| `MARVIS_PROVIDER` / `MARVIS_MODEL` | 覆盖默认 provider / 模型 |
| `MARVIS_WORKSPACE` | dsh 工作区；默认仓库根 |
| `DSH_HOME` | dsh 数据目录；默认 `data/dsh` |
| `MARVIS_DATA_DIR` | gateway 数据目录；默认 `data/` |
| `MARVIS_DB_PATH` | SQLite 路径；默认 `data/marvis.db` |
| `PORT` / `HOST` | gateway 端口 / 绑定地址；默认 `8787` / `127.0.0.1` |
| `MARVIS_GATEWAY_URL` | CLI / Web 代理目标；默认 `http://127.0.0.1:8787` |
| `AUTH_MODE` | `local`（默认）或 `password` |
| `AUTH_SECRET` / `AUTH_PASSWORD_HASH` | 密码模式必填；`pnpm auth:hash` 生成 hash |
| `AUTH_COOKIE_SECURE` | 本地 HTTP 调试设 `false` |

### 隔离测试数据

```powershell
$tmp = Join-Path $env:TEMP "marvis-verify-$(Get-Random)"
$env:MARVIS_DATA_DIR = $tmp
$env:MARVIS_DB_PATH = Join-Path $tmp "marvis.db"

# 新的 DSH_HOME 没有项目 profile，真实 provider 对话会报
# no adapter registered for provider "opencode-go"。
# 复制 profiles（含 cordis.patch.yml）后再指向它。
$dshHome = Join-Path $tmp "dsh"
New-Item -ItemType Directory -Force -Path $dshHome | Out-Null
robocopy .\data\dsh\profiles (Join-Path $dshHome "profiles") /E /NFL /NDL /NJH /NJS /NP
if ($LASTEXITCODE -ge 8) { throw "profile copy failed: $LASTEXITCODE" }
$env:DSH_HOME = $dshHome
```

只验证 HTTP / Web、不发消息时可以不复制 profiles；一旦要跑真实 provider 对话就必须复制。不要用生产数据做验证；不要提交 `data/`。

## 2. 数据位置

| 数据 | 位置 | 说明 |
|---|---|---|
| dsh profiles | `data/dsh/profiles` | provider / 插件配置；新 `DSH_HOME` 必须复制，否则真实对话报 `no adapter registered` |
| JSONL 事件日志 | `data/dsh/sessions/**` | 真相；回放 / 历史 / 预算都读它 |
| SQLite 投影 | `data/marvis.db` | 会话索引、用量 |
| 预算 directive | `data/dsh/budget/directives/` | 每轮写入 |
| 取消 directive | `data/dsh/cancel/directives/` | `chat.cancel` 写给 budget-guard |
| Web 构建产物 | `apps/web/dist/` | `pnpm build` 生成 |

## 3. Feature map

### 3.1 HTTP API

| 功能 | 入口 | 成功信号 |
|---|---|---|
| 健康 | `GET /api/v1/health` | 200 `{ok:true}`；有 DB 时 `db:"ok"` |
| 登录（密码模式） | `POST /api/v1/auth/login` | 200；Web 拿 Cookie，CLI 拿 token |
| 当前身份 | `GET /api/v1/auth/me` | 200 `{mode,aud,via}` |
| JSON-RPC | `POST /api/v1/rpc` | 200；`session.list` / `chat.send` / `chat.cancel` / `session.history` |
| SSE | `GET /api/v1/events?session_id=<id>` | `ready` → 事件 → `turn.end` |

RPC 方法：

- `session.list` / `session.archive` / `session.resume` / `session.history` / `session.event` / `session.title`
- `chat.send` → `{turn_id,session_id}`；同 `client_msg_id` 重试返回 `replayed:true`
- `chat.cancel` → `{cancelled,reason?}`
- `memory.list` / `memory.get` / `memory.search` / `memory.extract` / `memory.confirm` / `memory.reject` / `memory.update` / `memory.pin` / `memory.unpin` / `memory.supersede` / `memory.archive` / `memory.forget`
- `coach.goal_create` / `goal_update` / `goal_list` / `goal_get` / `obstacle_add` / `obstacle_select_main` / `strategy_add` / `breakpoint_propose` / `summary`
- `mastery.list` / `mastery.get` / `mastery.profile_list` / `profile_clone` / `profile_update` / `create_breakpoint` / `key_points` / `propose_key_points` / `confirm_key_points` / `questions` / `generate_questions` / `save_questions` / `attach_evidence` / `evidence` / `due` / `contest` / `summary` / `check`
- `eval.seed` / `eval.set_list` / `eval.set_get` / `eval.run` / `eval.ab` / `eval.run_list`

SSE 事件名（规范见 `docs/modules/gateway.md`）：`ready`、`resync`、`heartbeat`、`turn.start`、`step.start`、`step.end`、`message.done`、`tool.call`、`tool.result`、`session.title`、`budget.warning`、`budget.exceeded`、`error`、`turn.end`。

### 3.2 CLI

| 命令 | 成功信号 |
|---|---|
| `pnpm cli health` | JSON 里 `ok:true` |
| `pnpm cli chat "你好"` | 输出助手回复；退出码 0 |
| `pnpm cli chat --session <id> "继续"` | 同一会话；历史增加 |
| `pnpm cli sessions --json` | 可被 JSON 解析；包含会话 |
| `pnpm cli history <id> --json` | `messages` 数组 |
| `pnpm cli cancel <turn_id>` | `cancellation requested` 或 `turn already finished` |
| `pnpm cli replay <session.jsonl>` | 输出事件摘要 |

退出码：0 ok；1 error；2 bad usage；3 budget exceeded；130 interrupted。

### 3.3 Web

| 功能 | 入口 | 成功信号 |
|---|---|---|
| 登录 | 未登录时任意 URL 直接渲染登录页；`#password`；按钮「登录」 | 登录后 URL 不变；侧栏显示「密码模式」 |
| 本地模式 | `/` | 侧栏显示「本地模式」；无需登录 |
| 发消息 | `#composer-input`；按钮「发送」或 Enter | 用户气泡；助手回复；`turn.end` 后输入恢复 |
| 取消 | 运行中按钮「取消本轮」 | 显示「本轮已取消」，phase 回到 idle；SSE `turn.end(status=cancelled)` |
| 会话列表 | 侧栏 `nav[aria-label="会话列表"]` | 显示会话标题 / 未命名会话 |
| 新对话 | 按钮「新对话」 | 清空当前会话 |
| 刷新恢复 | 刷新页面 | 历史消息仍在；不重复 |
| 退出 | 密码模式侧栏「退出」 | 回到登录页 |

### 3.4 范围提醒

- 当前实际范围（M2 进行中）：gateway / CLI / Web / 会话索引 / auth / SSE / 预算；记忆 store–extract–inject、mastery、coach-goals、eval seed 已实现；coach dispatch / review / diagnose、proactive、eval 全量 gate 未实现。
- 关键路径（记忆抽取 / 注入、掌握度状态机、coach 派单 / 复盘、调度器 tick、评测 runner）待主人过手；不要断言未实现的模块；不要把 `PLAN.md` 的目标当成现状。

## 4. 验证配方

### 4.1 无 key 的自动 smoke（推荐每次改 gateway 都跑）

```powershell
pnpm verify:full
```

它跑：typecheck → lint → test → build → in-process smoke（health → chat.send → SSE turn.end → 同 client_msg_id 重放 → session.list）。不需要真实 provider。运行前先做 preflight：`npm_execpath` 指向的文件存在、PATH 上的 `pnpm` 可执行、Node 主版本满足 `package.json engines.node`；失败会直接打印原因，不进入步骤。

### 4.2 真实应用（需要 key）

```powershell
pnpm dev
# 另一终端
pnpm cli health
pnpm cli chat "你好"
pnpm cli sessions --json
pnpm cli history <session_id> --json
```

Web：

1. 打开 `http://localhost:5173`
2. 发一条消息，等回复
3. 刷新，确认历史还在
4. 再发一条同会话消息，确认上下文延续

### 4.3 重启 / 恢复

```powershell
# 发一条消息，记下 session_id
# Ctrl+C 停 gateway
pnpm gateway
pnpm cli chat --session <session_id> "还在吗"
```

成功信号：不报 `session not found`；JSONL 继续追加；历史能读回。

### 4.4 取消

```powershell
pnpm cli chat "写一段很长的内容"
# 另一终端拿 turn_id（chat 输出 / sessions?）
pnpm cli cancel <turn_id>
```

成功信号：`turn.end(status=cancelled)`；不再产生新的 assistant 事件。

### 4.5 证据

```text
命令：pnpm verify:full
退出码：0
摘要：typecheck ✅ / lint ✅ / test ✅ / build ✅ / smoke ✅
SSE：ready, message.done, turn.end(ok)
DB：session.list 1 条
NOT RUN：真实 provider 联调（无 key）
```

Web 证据：截图（登录后 / 回复后 / 刷新后）+ Network 里 `/api/v1/rpc` 200、`/api/v1/events` 200。

## 5. 常见故障

| 现象 | 先查 | 处理 |
|---|---|---|
| 502 `harness_error` | `OPENCODE_API_KEY` / provider 配置 | 设 key；看 gateway 日志里的 env 名 |
| `no adapter registered for provider "opencode-go"` | `DSH_HOME` 是否是新的空目录 | 新目录缺少 `profiles/sdk-minimal/cordis.patch.yml`；按「隔离测试数据」复制 `data/dsh/profiles`，或改用默认 `DSH_HOME` |
| 401 `unauthorized` | CLI token / Web Cookie | `pnpm cli login`；密码模式重新登录 |
| 密码登录 401 `invalid password`（密码确定正确） | 哈希生成方式 / `.env` 写法 | compose 的 `env_file` 里 `AUTH_PASSWORD_HASH` 必须单引号包住，否则 `$salt` / `$hash` 被 Compose 插值成空串；PowerShell 5.1 管道输入带 BOM，`hash-password.ts` 已剥离 |
| 403 `forbidden_origin` | 请求 Origin 不是 loopback | 用 `127.0.0.1` / `localhost`；不要用 LAN IP |
| 403 `csrf_required` | Cookie 模式 POST 缺 `x-marvis-csrf: 1` | Web 客户端会自动带；手写 curl 时补 |
| JSON-RPC `4090` `session_busy`（HTTP 200） | 同一会话已有 turn 在跑 | 等 `turn.end` 或取消 |
| SSE 没有 `turn.end` | session_id、Last-Event-ID、gateway 日志 | 用 `?replay=all` 重连；看 `/api/v1/events` 状态码 |
| Web 刷新丢历史 | JSONL 路径 / `DSH_HOME` | 确认 `data/dsh/sessions` 有文件；`session.history` 结果含 `messages` / `last_seq` |
| `pnpm build` 后 Web 仍旧 | gateway 启动时缓存了 `index.html` | 重启 gateway |
| 测试卡住 | dsh profile / provider | 单元测试不应依赖真实 provider；smoke 用 fake harness |
| `Cannot find module ...corepack/dist/pnpm.js`（verify 第一步就失败） | 全局 pnpm shim 是否指向已删除的 Node 版本 | 用可用的 corepack pnpm 直接调用，或修 shim；preflight 会探测 PATH 上的 pnpm 并打印 stderr 错误行 |

## 6. 清理

- `Ctrl+C` 停 `pnpm dev` / `pnpm gateway` / `pnpm web`。
- `pnpm gateway` 是 `tsx watch`：脚本里 `Stop-Process` 只杀父进程可能留下 watcher。按端口找 PID，再检查进程树：

  ```powershell
  Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*apps/gateway*' }
  ```

- 删除临时目录：`Remove-Item -LiteralPath $tmp -Recurse -Force`。
- 不要删除 `E:\marvis-data`（生产卷）。

## 7. 安全

- 不把 key / token / 密码写进 skill、日志、截图。
- 密码模式远程访问必须 HTTPS；`AUTH_COOKIE_SECURE=false` 只用于本地 HTTP。
- 敏感记忆规则见 `AGENTS.md`；验证时不要用真实敏感数据。
- 外部动作（发消息、删除、发布）先问。
