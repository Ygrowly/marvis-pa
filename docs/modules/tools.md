# tools · 工具与三级权限

> M0 自研 dsh 插件 `@marvis/marvis-tools`。给 agent 三个带权限标注的工具；审批走 dsh 的 approval seam，不在插件里造一套。
> 状态：v0.1（2026-11-27，M0：注册 / 权限 / 审计 / fail-closed）。

## 1. 边界

**拥有**

- 三个工具的定义、参数校验与执行：`file_read` / `memory_note` / `web_search`。
- 工具权限分级：L1 自动 + 审计；L2 写 / L3 外部动作走审批。
- 工具调用审计：`tool-audit.jsonl`，一次调用一条。
- `file_read` 的 workspace 边界与 symlink 逃逸防护。
- `memory_note` 的本地 notes inbox（`notes.jsonl`）。

**不拥有**

- 审批 UI / 审批策略（归 dsh `dsh-user-approval`；插件只调用 `ctx.get('approval')`）。
- 记忆的转正、去重、注入（归 `memory-*`，M2）；M0 的 notes 只是原始 inbox。
- 通用 web 搜索能力（当前是 DuckDuckGo Instant Answer API，够用即可）。
- MCP 工具 / 子 agent 工具（M3）。

**接口**

- dsh：`ctx.tools.register(defineTool(...))`；执行时拿到 `ToolExecution`（`agent` / `callId` / `signal`）。
- 审批：`approval.request({agent, toolName, callId, reason, signal})`，只接受 `allowed-once` 为通过。
- 下游：工具结果以文本渲染给模型；审计落 `$DSH_HOME/marvis/tool-audit.jsonl`。

## 2. 分级与工具

| 工具 | 级别 | 行为 | 未挂审批服务时 |
|---|---|---|---|
| `file_read` | L1 读 | 读 workspace 内 UTF-8 文本，行号输出，默认 200 行 / 上限 2000 行 / 100KB | 照常执行 + 审计 |
| `memory_note` | L2 写 | 追加一条本地 note（≤5000 字符，tags ≤200 字符） | fail-closed，不写 |
| `web_search` | L3 外部 | 调 DuckDuckGo Instant Answer API（10s 超时，≤10 条） | fail-closed，不联网 |

- **L1 为什么也审计**：读操作不改变状态，但可能接触敏感文件；审计是事后追溯的最低成本。
- **fail-closed 的原因**：sdk-minimal 默认不挂 approval 服务；如果「没有审批服务」被解释成「自动通过」，等于 L2/L3 静默降权。现在缺服务就拒绝，错误信息明确说 no approval service。
- **路径边界**：`file_read` 先 `path.resolve` 再 `realpathSync`，两次都必须在 `workspaceRoot` 内；symlink 指向外部也会被拒。

## 3. 一次工具调用的生命周期

```text
model emits tool call
  -> parse / validate args（ToolArgsError 直接回给模型）
  -> policy.authorize(tool, level, exec, detail)
       L1: audit(allowed) -> execute
       L2/L3:
         ctx.get('approval') === undefined
           -> audit(no-approval-service) -> throw ToolPermissionError
         approval.request(...)
           allowed-once -> audit(allowed) -> execute
           rejected / cancelled / unavailable
             -> audit(decision) -> throw ToolPermissionError
  -> execute（路径检查 / 写文件 / HTTP）
  -> render tool result
```

- 审批拒绝与参数错误分开：参数错误让模型改参数重试；权限拒绝让模型停止或换方案。
- 审计先写、再执行；审计写失败只 warn，不阻断工具（审计是观测，不是安全边界）。
- `exec.signal` 透传给审批与 HTTP；用户取消时 `web_search` 的 fetch 一并中止。

## 4. 数据模型

### `tool-audit.jsonl`（append-only）

路径：`$DSH_HOME/marvis/tool-audit.jsonl`

```json
{"time":1760000000000,"tool":"memory_note","level":"L2","decision":"allowed","sessionId":"session-...","detail":"append 42 chars"}
```

- `decision`：`allowed` / `rejected` / `cancelled` / `unavailable` / `no-approval-service`。
- `detail` 只放短描述（路径 / 字符数 / query 前 60 字），不放完整正文。
- 审计不记录工具返回值；会话正文在 dsh 事件日志。

### `notes.jsonl`（append-only inbox）

路径：`$DSH_HOME/marvis/notes.jsonl`

```json
{"id":"note-<uuid>","text":"...","tags":["preference"],"createdAt":"2026-11-27T00:00:00.000Z"}
```

- M0 只是 inbox，不是 memory-store；转正 / 去重 / 敏感标记留给 M2。
- 不写密钥；工具描述里明确「do not store secrets」。

### 插件配置（profile patch）

```yaml
- insert:
    - id: marvis-tools
      name: '@marvis/marvis-tools'
      config:
        dataDir: !!js dshHomePath('marvis')
        workspaceRoot: !!js process.env.MARVIS_WORKSPACE ?? process.cwd()
```

- `dataDir` 在 profile 中指向 `$DSH_HOME/marvis`；单独加载插件时默认 `<cwd>/data/marvis`。
- `workspaceRoot` 默认进程 cwd；gateway 启动时把 `MARVIS_WORKSPACE` 默认设为仓库根，保证与 dsh turn 的 cwd 一致。
- `webSearchEndpoint` 可覆盖（自建 / 测试）；默认 `https://api.duckduckgo.com/`。
- 插件构建为 `dist/plugin.js`，以 `link:` 安装；卸载以移除 profile patch 为准。

## 5. 与其它模块的边界

- **dsh / approval**：审批服务由 composition 提供；本插件只消费，不实现。
- **budget-guard**：互不感知；工具循环产生 step，预算在 `agent/pre-step` 拦下一步。
- **memory-store（M2）**：`notes.jsonl` 是原始输入，不是最终记忆表；M2 可把 note 作为 candidate 来源之一。
- **gateway / CLI**：不直接调用工具；工具只在 dsh turn 内由模型触发。
- **安全**：L3 外部动作必须先问；本模块只负责把「需要审批」送到 approval，不替用户做决定。

## 6. v1 范围 / 延后 / 待验证

**v1 范围**

- 三个工具 + 三级权限 + 审计 + fail-closed。
- `file_read` workspace 边界；`memory_note` 本地 inbox；`web_search` 最小只读搜索。

**延后**

- 更完整的搜索后端 / 结果缓存（M3 评估）。
- 工具结果分页 / 大文件流式读（按需）。
- 审批「记住本次会话」/ 白名单（归 approval 策略，M3）。
- MCP 工具桥接（M3）。

**已验证（2026-11-27）**

- 单元测试：L1 自动 + 审计、L2/L3 在无 approval 时 fail-closed、审批拒绝 / 取消、路径逃逸与 symlink 逃逸、参数校验、notes 写入。
- 真实 provider（opencode-go / `deepseek-v4.1-flash`）：模型实际调用 `file_read` 读回 `MARVIS_M0_PROBE_OK` 并落 `allowed` 审计；`memory_note` 被拒（`no-approval-service`），`notes.jsonl` 未创建；`web_search` 被拒（`no-approval-service`），未发出网络请求。
- workspace 根：gateway 启动时统一 `MARVIS_WORKSPACE` 默认仓库根后，`file_read` 相对路径与 dsh cwd 一致；修复前首次演练把相对路径解析到了 `apps/gateway`，模型改用 `pwsh` 绕过。

**待验证**

- 挂上真实 approval 服务后的 `allowed-once` / 拒绝 / 取消链路（M3，NOT VERIFIED）。
- 模型在真实任务中主动选择 `file_read` 而非 `pwsh` 的偏好（本次是显式指令触发）。

## 7. 变更记录

- 2026-11-27：v0.2，真实 provider 验证：L1 `file_read` 成功 + 审计、L2/L3 fail-closed、workspace 根统一到仓库根。
- 2026-11-27：v0.1，M0 落地：注册 `file_read`（L1）/ `memory_note`（L2）/ `web_search`（L3）；`ToolPolicy` 统一授权与审计；无 approval 服务时 L2/L3 fail-closed；`file_read` 双重 realpath 边界；notes / audit 两个 JSONL。
