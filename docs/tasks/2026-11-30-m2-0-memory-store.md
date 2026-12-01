# TASK-2026-11-30 M2-0 memory-store：schema + 领域规则 + 检索

> 状态（2026-11-30）：store 层完成，R1–R8 有单测 / 全量验证证据；RPC / CLI / extract / inject 未做，见文末 NOT RUN。独立 review 已收口，见文末；2 项转后续（文件拆分、事件日志缺口）。
> 后续修订：M2-1 v0.5（2026-12-01）改为 `user_stated` 直接 active、`inferred` preference/procedure 人工确认；本文保留 M2-0 当时口径。

## 目标

实现 `memory-store` 的存储层：四类记忆、证据、状态生命周期、confidence、FTS5 检索、导出；为后续 `memory-extract` / `memory-inject` / CLI 审核提供稳定接口。

## 非目标

- 不做抽取（`memory-extract`，M2-2）。
- 不做注入排序 / token 预算 / dsh 注入（`memory-inject`，M2-3）。
- 不做 gateway RPC / CLI `memory` 命令（M2-1）；本切片只到可测的 store 层。
- 不做向量检索、实体图谱、批量导入旧笔记。
- 不做掌握度 / coach / eval。

## 实现选择（2026-11-30，本轮提议）

| 决策 | 选择 | 理由 |
|---|---|---|
| 数据库 | 复用 `marvis.db`，新增 `memories` / `memory_evidence` / `memories_fts`；`PRAGMA user_version` 1 → 2 | 单写者 + 单文件备份；避免第二个 db 文件和跨库备份 |
| DB bootstrap | 新增 `apps/gateway/src/db.ts` 统一打开连接、pragmas、迁移；session / memory 共享同一个 `DatabaseSync` | 一个进程一个连接；内存测试同一连接；避免多连接 WAL 写锁与 `:memory:` 分裂 |
| 中文检索 | FTS5 `trigram` 处理 ≥3 字查询；任一词 <3 字时整条查询回退 `LIKE`（`ESCAPE '\'`） | 实测 SQLite 3.50.4 trigram 对 2 字中文返回 0；`LIKE` 在个人记忆规模足够；零新依赖 |
| FTS 同步 | `memories_fts(memory_id UNINDEXED, content)` + INSERT/UPDATE/DELETE 触发器 | 避免应用层漏同步；`memories.id` 是 TEXT 主键，不适合 external-content rowid |
| ID | `mem-<uuid>` | 与 `session-` / `note-` 前缀一致；文档里的 `mem_123` 视为示意 |
| 候选转正 | 抽取产生的记忆一律 `candidate`；用户显式确认（CLI / 明确「记住这个」）才 `active`；store 另按「≥2 个不同 `session_ref`，且存在两条证据日期相差 ≤14 天」自动转正；带 `supersedes_id` 的候选不自动转正 | 保守默认；避免冲突候选在用户未确认时变成 active；修正 `memory-store.md` §10 示例与 §3 状态机不一致 |
| confidence | `user_stated` 1.0（contested 0）；`inferred` `min(0.9, 0.3 × 不同 observed_at 日期数)`；`imported` 0.5；写入/证据变化时重算 | 按 `memory-store.md` §4；contested 只按文档对 user_stated 降 0 |
| 导出 | JSONL（meta + memory + evidence）与 Markdown；`sensitive` 默认内容 / excerpt / source_ref / subject_id 脱敏；Markdown 字段压成单行；`includeSensitive` 显式开启 | M2 验收⑤；默认安全 |
| 长度约束 | `content` ≤200 字；`excerpt` ≤500；`source_ref` ≤500；`importance` 1–10 | 一条记忆一个事实；防止整段对话复制；与 extract 校验一致 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | 四类记忆 + 证据 + `source_ref` | must | 建 preference / fact / event / procedure 各一条，带 1–3 条 evidence → `get` 返回四类与证据；无 evidence 的 create 被拒 | 单测 |
| R2 | 状态生命周期 | must | candidate → confirm → active；active → contest → contested → confirm → active；任意 → archive；确认取代后旧 superseded / 新 active | 单测 |
| R3 | 转正规则 | must | 两个不同 `session_ref` 且 14 天内 → 自动 active；同一 session 两次 / 超过 14 天 → 仍 candidate；带 `supersedes_id` → 不自动转正 | 单测 |
| R4 | confidence | must | `user_stated` 1.0；`inferred` 1/2/3 个日期 → 0.3/0.6/0.9；`imported` 0.5；user_stated contested → 0 | 单测 |
| R5 | FTS5 中文检索 | must | 4 字中文查询命中并排序；2 字中文查询走 LIKE 命中；更新内容后旧词不命中、新词命中；状态 / kind / subject 过滤生效 | 单测 |
| R6 | 计量与反馈 | must | `markRetrieved` / `markUsed` 递增计数与时间；`feedback` 只接受 -1/0/1 | 单测 |
| R7 | 敏感导出脱敏 | must | 含 sensitive 记忆 → 默认 JSONL / Markdown 的 content / excerpt / source_ref / subject_id 脱敏；Markdown 多行 source_ref 压成单行；`includeSensitive` 才输出原文 | 单测 |
| R8 | 全量验证不回退 | must | `pnpm verify:full` → exit 0 | 命令输出 |

## 不变量 / 边界

- 单写者：store 只在 gateway 进程内使用；本切片不暴露 RPC，CLI 不能直接写库。
- `source_ref` 可回溯：每条记忆至少一条 evidence；evidence 不复制会话原文（excerpt ≤500）。
- 记忆不静默覆盖：`supersede` 必须旧 active / contested + 新 candidate + 同 kind / subject；新候选确认前旧记忆不变。
- `supersedes_id` 用 partial unique index（candidate / active / contested）保证同时只有一条 live 取代者；被拒绝 / 归档的候选不永久占用槽位。
- 有 live 取代候选时不能归档旧记忆：先确认 / 拒绝候选，避免候选既不能 `confirm` 也无法 `supersede` 的死锁。
- `confidence` 是派生缓存，evidence 或状态变化时按公式重算。
- 敏感：`sensitivity='sensitive'` 入库但默认导出脱敏；本切片不做注入，因此不涉及「只本地注入」的运行时判断。

## 切片

| # | 切片 | 可独立验收的行为 | commit |
|---|---|---|---|
| 1 | 任务卡 + `memory-store.md` 口径修订 | 决策与验收口径有出处 | 本分支 |
| 2 | `db.ts` + session-store 接入共享连接 | 迁移 v1→v2；既有 session 测试不回退 | 本分支 |
| 3 | `memory-store.ts`：create / evidence / 状态机 / confidence | R1–R4 单测 | 本分支 |
| 4 | 检索 / 计量 / 导出 | R5–R7 单测 | 本分支 |
| 5 | 全量验证 + 证据 | R8 | 本分支 |

## 关键路径 / 人工过手

- 本切片是记忆层的存储地基，不是抽取 / 注入关键路径；主人需过目：状态机转换、自动转正条件、敏感导出默认值。
- 后续 `memory-extract` / `memory-inject` 按学习协议由主人手写核心逻辑；本切片提供接口与测试基线。

## 已知风险

| 风险 | 对策 |
|---|---|
| trigram 对 2 字中文无效 | 短查询走 LIKE；真实语料上再评估召回 |
| LIKE 回退无 BM25 分数 | 统一给 0.5 中性分，inject 排序时再按 importance / recency 区分；标「假设，待验证」 |
| FTS 触发器与迁移顺序 | 迁移在事务内建表 + 触发器；单测覆盖 update / delete 同步 |
| `user_stated` 也先入 candidate 可能增加审核负担 | 明确「记住这个」= 显式确认，直接 active；其余候选在 CLI review 里批量确认 |
| 200 字上限对导入旧笔记偏紧 | v1 按「一条一个事实」；导入时拆条，M2.x 再评估 |

## 证据（2026-11-30）

```text
# 机制 spike（node:sqlite，SQLite 3.50.4）
FTS5 可用；tokenize='trigram'
  '面试前先写三个项目故事' MATCH '项目故事' → 1
  MATCH '面试' → 0（2 字不足 3 字符）
  → 短查询回退 LIKE

# 新增单测（临时 / 内存库）
pnpm exec vitest run apps/gateway/src/memory-store.test.ts apps/gateway/src/db.test.ts
  → 2 files / 31 tests passed
覆盖：四类 + 证据、状态机、自动转正（14 天 / 独立 session）、confidence、
      FTS + LIKE 回退、通配符转义、FTS 更新同步、过滤、计量、导出脱敏、
      迁移 v1→v2、未来版本拒绝、拒绝候选释放 supersede 槽位、归档挡住 live 候选、
      状态变化重算 confidence、subject_id / Markdown 单行脱敏

# 全量验证
pnpm verify:full → PASS
  typecheck / lint / 40 files / 363 tests / build / smoke

NOT RUN：
- 真实语料上的中文召回与排序质量（只用 fixture 验证机制）。
- gateway RPC / CLI `memory` 审核命令（M2-1）。
- memory-extract / memory-inject（M2-2 / M2-3）。
- Web 端记忆翻看 / 编辑。
```

## 独立 review（2026-11-30）

冻结工作树后按 standards / spec 两轴 review。主要问题与处理：

| # | 问题 | 处理 |
|---|---|---|
| 1 | `supersede` 未保护 `user_stated`：`inferred` 可静默取代 | 加 `confirmedByUser` 守卫 + 单测 |
| 2 | FTS 测试可能靠 LIKE 回退误过，未真正验证 trigram | 断言 FTS 分数 = 1、`memories_fts` 行数 |
| 3 | `sensitive` 在 `get` / `list` / `search` 未脱敏 | 加 `includeSensitive` 选项与脱敏 helper（content / subject_id / evidence 字段）+ 单测 |
| 4 | 模块文档 DDL 缺 CHECK / FK / 唯一索引 / 触发器 | 补 §7.2 + §7.1 触发器全文 |
| 5 | `archive` / `supersede` 后缓存 `confidence` 过期 | 状态变化时按公式重算 + 单测 |
| 6 | 有 live 取代候选时 `archive` 旧记忆造成候选死锁 | 拒绝归档并提示先处理候选 + 单测 |
| 7 | 导出泄漏 `sensitive` 的 `subject_id`；Markdown `source_ref` 可换行注入 | JSONL 置空 / Markdown 脱敏 + `oneLine` + 单测 |
| 8 | `memory-store.ts` 约 1300 行，validation / export helper 与仓储类同文件 | **转后续**：M2-1 接 RPC 前按职责拆分，避免现在为拆而拆 |
| 9 | DOMAIN 不变量 #2（记忆变更走 JSONL 事件、状态是投影）未满足 | **转 M2-1 决策**：当前直接写 SQLite；事件日志 / 投影重建或修订不变量，需主人定，见下 |

未决（M2-1 前必须定）：

- 记忆事件日志：M2-0 的写入是 SQLite 直写，没有 append-only 事件流，因此不满足 `DOMAIN.md` 不变量 #2 的字面要求。两个方向：(a) 增加记忆事件日志 + 可重建投影；(b) 修订不变量，明确「记忆状态以 DB 为准，`source_ref` 指向会话真相」。属设计决策，不在此切片擅自实现。
- `memory-store.ts` 拆分：建议 `memory-validation.ts` / `memory-export.ts` / `memory-store.ts` 三块，等 M2-1 接口稳定后再做。

## 复盘（待主人按学习协议完成）
