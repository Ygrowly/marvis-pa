# TASK-2026-12-01 M2-1 记忆治理：scope + authority + tombstone + audit

> 状态（2026-12-01）：store 治理层（schema v3）完成，R1–R12 有单测 / `verify:full` 证据；初版独立 review 9 条、转正分层追加独立 review 5 条均已修复；RPC / CLI / extract / inject 未做，见文末 NOT RUN。主人逐行过手待做。

## 目标

在 M2-0 store 层上补三块 schema 级地基与一个审计面：

1. **scope**：user / project / agent 隔离，读写默认 `user:owner`；
2. **authority + pinned**：agent 写入默认 agent authority；`user_stated` 直接陈述可自动 active；用户契约短、常驻、不可被 agent 静默改；
3. **rejected-value tombstone**：拒绝 / 取代 / 遗忘的值不能换 id 复活；
4. **append-only audit**：每次状态变更留 before/after，审计不可改删；
5. **转正分层**：`user_stated` 直接 active；`inferred` preference / procedure 只能用户确认；`inferred` fact / event 保留证据转正；低价值候选 30 天归档。

## 非目标

- 不做 gateway RPC / CLI `memory` 审核命令（下一切片，M2-1b）。
- 不做 `memory-extract` / `memory-inject`（M2-2 / M2-3）。
- 不做向量检索、语义级 tombstone、实体图谱、批量导入。
- 不做多用户 / 团队 scope、审计导出 / 可视化。
- 不做 MCP / profile-serve。

## 已拍板决策（2026-12-01）

| # | 决策 | 选择 |
|---|---|---|
| 1 | 分层 | L0 工作记忆 / L1 项目共识 / L2 个人记忆 / L3 学习状态分开；本切片只做 L2 |
| 2 | schema v3 时机 | 现在加 scope + authority + pinned + tombstone + audit |
| 3 | 转正与注入 | `inferred` preference / procedure 必须人工确认；`user_stated` 直接陈述可直接 active；注入设相关性阈值、无命中不注入（阈值在 M2-3 实现） |
| 4 | 多工具顺序 | M2 先 RPC / CLI，M2.x 加 stdio MCP；项目层继续 AGENTS.md |
| 5 | 转正分层 | `user_stated` + normal + 非 supersede 直接 active；sensitive / supersede / imported 留 candidate |
| 6 | 审核负担 | A/B 自动；C 周报批量 + 低价值 30 天归档；D 对话内确认 + 周报异常；不让用户逐条确认 |

## 需求 × 验证条件

| # | 需求 | 级别 | 验证条件（前置 → 操作 → 期望） | 证据 |
|---|---|---|---|---|
| R1 | scope 隔离 | must | 建 user 与 project 各一条 → 默认 `list` 只返回 user；显式 project scope 只返回 project；只传 scope_type 报错 | 单测 |
| R2 | authority 派生 | must | `user_stated` → authority=user；`inferred` → agent；agent 不能 update / archive 用户授权记忆 | 单测 |
| R3 | 转正分层 | must | inferred preference / procedure 两个 session → 仍 candidate；inferred fact / event 两个 session → active；user_stated 直接 active | 单测 |
| R4 | 用户确认升级 | must | candidate confirm → active + authority=user；auto-active fact 再 confirm 也升 user | 单测 |
| R5 | rejected-value tombstone | must | reject 候选 → archived + tombstone；同 scope / kind / subject 同归一化值 create 被拒；用户 override 可 lift；lift 后可再记 | 单测 |
| R6 | supersede tombstone | must | 取代旧值 → 旧值写 tombstone；旧值再 create 被拒；旧记忆 superseded / 新 active | 单测 |
| R7 | pinned 契约 | must | confirm 后 pin → pinned=true + authority=user；pinned 不能 archive；unpin 后可 archive；pinned 列表可查 | 单测 |
| R8 | append-only audit | must | create / confirm / pin / unpin 有审计；直接 UPDATE / DELETE `memory_audit` 被触发器拒绝；`list_audit` 可读 | 单测 |
| R9 | 导出兼容 | must | JSONL / Markdown schema_version=2；带 scope / authority / pinned；敏感默认脱敏不回退 | 单测 |
| R10 | 全量不回退 | must | `pnpm verify:fast` → exit 0 | 命令输出 |
| R11 | user_stated 例外 | must | user_stated + normal + 非 supersede → active + authority=user；sensitive / supersede / imported → candidate | 单测 |
| R12 | 低价值候选归档 | must | candidate + agent authority + normal + 无 supersede + importance ≤3 + `created_at` 严格超过 30 天 → archived；audit system/stale_candidate；无 tombstone；高 importance / sensitive / active / 30 天整不归档；低价值 preference 归档有独立用例 | 单测 |

## 不变量 / 边界

- 单写者：store 只在 gateway 进程内使用；本切片不暴露 RPC，CLI 不能直接写库。
- `source_ref` 可回溯：每条记忆至少一条 evidence；evidence 不复制会话原文（excerpt ≤500）。
- 记忆不静默覆盖：`supersede` 必须旧 active / contested + 新 candidate + 同 scope / kind / subject；新候选确认前旧记忆不变；旧值写 tombstone。
- `authority='user'` 的记忆：agent 不能 update / archive / forget / pin / supersede；只能 contest / add_evidence / 提候选。
- `user_stated` + normal + 非 supersede 直接 active；`inferred` preference / procedure 只能用户 `confirm`；`inferred` fact / event 才允许证据转正；sensitive / supersede / imported 留 candidate。
- 低价值候选（candidate + agent authority + normal + 无 supersede + importance ≤3 + 30 天）归档不写 tombstone；audit `actor='system'`、`reason='stale_candidate'`。
- `pinned=1` 仅 active + authority=user；最多 20 条；archive / supersede 前必须 unpin。
- tombstone 匹配键 `(scope, kind, subject, normalized_value)`；归一化 NFKC + trim + 折叠空白 + lowercase；live 唯一；用户可 lift / override。
- `memory_audit` append-only（触发器拒绝 UPDATE / DELETE）；审计与状态变更同事务。
- 敏感：`sensitivity='sensitive'` 入库但默认导出脱敏；审计只本地、不进入导出 / 开放接口；本切片不做注入。

## 切片

| # | 切片 | 可独立验收的行为 | commit |
|---|---|---|---|
| 1 | 任务卡 + 模块文档口径修订 | 决策与验收口径有出处 | 本分支 |
| 2 | `db.ts` v3 迁移 | v1 / v2 → v3；新表 / 列 / 索引 / 触发器；既有行回填 authority | 本分支 |
| 3 | store：scope + authority + 权限矩阵 | R1 / R2 / R4 | 本分支 |
| 4 | store：tombstone + reject / forget / lift | R5 / R6 | 本分支 |
| 5 | store：pinned + audit | R7 / R8 | 本分支 |
| 6 | 导出 v2 + 全量验证 | R9 / R10 | 本分支 |
| 7 | 转正分层 + stale archive | R11 / R12 | 本分支 |
| 8 | 下一任务卡：RPC / CLI review | 下一步 | 未开始 |

## 关键路径 / 人工过手

- 本切片是记忆层的治理地基，属于关键路径的存储侧；主人需逐行过目：状态机转换、权限矩阵、tombstone 归一化与唯一性、迁移 v2→v3、审计 append-only 触发器。
- 下一阶段 `memory-extract` / `memory-inject` 的核心逻辑仍按学习协议由主人手写；本切片提供接口、schema 与测试基线。
- 本切片未 commit；主人 review 后再决定提交粒度（一个任务一个 commit）。

## 已知风险

| 风险 | 对策 |
|---|---|
| tombstone 归一化挡不住同义改写 | 文档标已知限制；语义匹配延后，不假装解决 |
| `inferred` preference / procedure 审核负担 | A/B 档自动；C 档周报批量 + 30 天归档；D 档对话内确认；周报只列异常 |
| `user_stated` 直接 active 误记 | `source_ref` 必须指向 user 事件；audit + 一键纠正；观察 2–4 周误记率，必要时加 `source_quote` 校验 |
| pinned 20 条上限可能不够 / 太多 | 初始假设；M2-3 注入实测后校准 |
| 审计含敏感正文 | 只本地；不导出 / 不进开放接口 / 不进 eval |
| v3 `ALTER TABLE` 不能加表级 CHECK | 枚举 CHECK 在列上；pinned 与状态一致性由应用层守卫 + 单测 |
| 既有 M2-0 测试默认 preference 自动转正 | 已改测试：自动转正用例改 fact / event；新增 preference / procedure 不转正用例 |

## 转正分层追加（2026-12-01）

拍板：A/B 自动，C 周报批量 + 低价值 30 天归档，D 对话内确认 + 周报异常；不让用户逐条确认。实现：

- `create` / `addEvidence` 改用 `autoActivationEligible`：`user_stated` + normal + 非 supersede → active；`inferred` fact/event 证据够 → active；其余 candidate。
- `addEvidence` 自动转正前检查 live tombstone：命中则保持 candidate，避免被拒值靠补证据复活。
- 新增 `archiveStaleCandidates()`：candidate + agent authority + normal + 无 supersede + importance ≤3 + `created_at` 严格超过 30 天 → archived，不写 tombstone；`add_evidence` 不重置计时；低价值 D 档（inferred preference/procedure）同样归档。
- 周报 / 对话内确认 UI 不在本切片，归 M2-1b / M2-3。

## 转正分层独立 review（2026-12-01 追加）

| # | 问题 | 级别 | 处理 |
|---|---|---|---|
| 1 | `addEvidence` 自动转正不检查 live tombstone，被拒值可靠补证据复活 | medium | 转正前 `findLiveRejectionByMemory`；命中保持 candidate；加回归单测（两个同值候选，拒一个，另一个补证据仍 candidate） |
| 2 | stale archive 按 `created_at` 但注释说「未动过」，文档「超过 30 天」与 SQL `<=` 不一致 | medium | 注释改为「created more than」；SQL 改 `<`；加 30 天整不归档边界单测 |
| 3 | 归档条件会带走低价值 D 档（inferred preference/procedure），与原文档 D 档只写「对话内确认 / 周报异常」冲突 | low | 确认广泛归档可接受（清理非拒绝、可重新抽取）；文档补 D 档低价值 30 天归档；加低价值 preference 归档单测 |
| 4 | 「replacement 候选不自动转正」用例用默认 preference，本来就不会转正，测试空转 | low | 旧 / 新都改 `kind='fact'`，真正覆盖 `supersedes_id` 守卫 |
| 5 | `memory-extract.md` 仍写「写 candidate」；`memory-store.md` tombstone 检查清单漏 `addEvidence` | low | 两处文档更新：extract 不决定状态；store tombstone 清单补 `add_evidence` |

## 证据（2026-12-01）

```text
# 定向单测
pnpm exec vitest run apps/gateway/src/memory-store.test.ts apps/gateway/src/db.test.ts
  → 2 files / 56 tests passed

# 快速全量
pnpm verify:fast → PASS
  typecheck exit 0
  lint exit 0
  test 40 files / 388 tests passed

# 全量验证
pnpm verify:full → PASS
  typecheck / lint / test (40 files / 388 tests) / build / smoke 全部 exit 0

NOT RUN：
- gateway RPC / CLI `memory` 审核命令（M2-1b）。
- memory-extract / memory-inject（M2-2 / M2-3）。
- 周报 / 对话内确认 UI。
- 真实语料上的 tombstone 漏网率、阈值 0.35、pinned 上限、user_stated 误记率、30 天归档阈值。
- Web 端记忆翻看 / 编辑。
```

## 独立 review（2026-12-01）

独立 agent 对未提交 diff 做 standards / spec 两轴 review，并用 scratch 脚本复现问题。处理：

| # | 问题 | 级别 | 处理 |
|---|---|---|---|
| 1 | pinned 契约可被 contest，contested 仍带 pinned 注入 | high | `contest` 对 pinned 抛 `MemoryStateError`；加单测 |
| 2 | agent supersede 只检查旧记忆 authority，可用 user_stated 新候选绕过 | medium | agent actor 要求双方都是 authority=agent；加单测 |
| 3 | 用户动作默认 actor=user，agent 侧漏传参数即获用户权限 | medium | 所有 mutation 默认 actor=agent；用户动作必须显式 actor=user；测试全部显式传参 |
| 4 | create 只传 scope_type / scope_id 之一会静默补默认值 | medium | `normalizeScope` 要求两者同时提供；加单测 |
| 5 | `overrideRejection` 无 live tombstone 也会升 authority=user | medium | 仅在真的有 live rejection 且 actor=user 时升级；加单测 |
| 6 | `INSERT OR REPLACE INTO memory_audit` 可绕过 UPDATE/DELETE 触发器 | low | 加 `memory_audit_no_replace` BEFORE INSERT 触发器；加单测 |
| 7 | 旧 authority=user 但 origin=inferred 可被 user actor 无 flag 取代 | low | 旧 authority=user 时统一要求 `confirmedByUser=true`；测试更新 |
| 8 | 测试缺口：agent 专属动作、supersede 矩阵、pinned contest、partial scope、archive 不写 tombstone、update 到拒绝值、auto-active confirm | — | 新增 8 个用例；定向 48 tests |
| 9 | `db.test.ts` 的 v2 stub 只有 4 列，不是真实旧 schema | — | 保留；reviewer 另行用真实 v1 文件验证 v1→v3 可迁移 + 幂等，未入库为自动化测试（待补） |

> 上表是 M2-1 初版 review；转正分层（R11 / R12）的追加 review 见下一节。

## 复盘（待主人按学习协议完成）
