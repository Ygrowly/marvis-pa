# M2 复盘 · 记忆层 v1

> 状态：进行中（2026-12-03）。M2 未结束；本文件先记学习过程，阶段结束时补「易错点 / 面试问答 / 如果重造」。
> 产品规范正本仍是 [`modules/memory-*.md`](modules/)；本文件只记学习与验证，冲突时以源码 / 实测为准。

## 出口

闭卷讲清：一条记忆从会话到下次注入，经过哪些关卡、每道关卡防什么。

## 目标地图

```mermaid
flowchart TD
  A[会话事件日志] -->|extract：会话结束 / 手动 / 启动补跑| B[candidate + evidence]
  B -->|store 转正规则| C{够格转正?}
  C -->|user_stated；inferred fact/event + 2 个独立会话| D[active]
  C -->|inferred preference/procedure；sensitive；supersede| E[等人确认]
  E -->|confirm| D
  E -->|reject| F[archived + tombstone]
  D -->|inject：同 scope + 阈值 + 场景预算| G[下一轮上下文]
  D -->|pinned 契约| G
  G -->|引用 / 反馈| H[retrieved / used / feedback]
```

## 分层记录

| 层 | 问题 | 当前 | 断点 / 补讲 | 复训 |
|---|---|---|---|---|
| G0 链路 | 一句话到下次对话经过什么 | L3 | 主干对；缺状态细节 | D1 |
| G1 转正 | candidate 什么时候能变 active | L3 | 一开始只想到「人工确认」；补讲 origin / kind / 证据数 / 敏感度四要素 | D1 |
| G2 触发 | 什么时候抽取 | L2 | 原以为按时间间隔；实际是 session_end / manual / catch_up | D3 |
| G3 注入 | 哪些记忆进上下文、怎么防塞爆 | L3 | 检索 + 上限方向对；补讲 active only、scope、阈值 0.35、加权排序、场景预算 | D1 |
| G4 契约 | pinned 为什么单独预算、不看相关性 | L3 | 答对「每轮都要遵守」；补讲 20 条 / 100 token 硬上限 | D3 |
| G5 证据 | 为什么 inferred fact 要 2 个会话 | L3 | 答对同会话只算一次 | D3 |
| G6 取代 | 新旧值冲突怎么处理 | L3 | 答对「用户确认」；补讲 candidate + supersedes_id、tombstone | D1 |
| G7 临时状态 | 「这周不行下周行」怎么记 | L3 | 曾把临时状态和 tombstone 混在一起；补讲 archive / reject / event 三分离 | D1 |
| G8 scope | 为什么不能一个池子 | L3 | 答对项目记忆串台；补讲 scope 由调用方给、注入不跨 scope | D3 |
| G9 敏感 | 敏感内容存哪、去哪 | L3 | 答对存 + 标 sensitive；补讲不进 eval / 导出脱敏 / 不进日志 | D3 |
| G10 度量 | retrieved 高是不是命中率高 | L3 | 答对「检索到不等于用上」；补讲 used 是代理、真命中靠 eval 抽样 + A/B | D7 |

- 等级口径：0 没听过 / 1 听过 / 2 能跟读 / 3 提示下能做 / 4 独立闭卷 / 5 能教。当前多数 L3，未达 4；下次复训换新场景重测。
- 已重画主图：2026-12-03（口述版，未落纸）。

## M2-3 注入学习（2026-12-03 起）

### 出口

闭卷画出「一条 active 记忆如何被选中、裁剪、送到本轮上下文」的链路，说清 4 个取舍（阈值、pinned 独立预算、指令一次性、plugin record），并能在代码 / 测试里指出对应分支与断言。

### 主图

```mermaid
flowchart TD
  G0[G0 链路与职责<br/>gateway 算块 → 指令文件 → 插件 pre-step] --> G1[G1 资格<br/>active + 同 scope + 非 sensitive<br/>pinned / authority 分流]
  G1 --> G2[G2 检索与阈值<br/>FTS5 top20 → relevance ≥ 0.35]
  G2 --> G3[G3 排序<br/>五因子加权]
  G3 --> G4[G4 裁剪<br/>去重 + subject ≤2 + 条数/token 预算]
  G4 --> G5[G5 格式与位置<br/>契约块 + 相关块；UserMessage 最前；source.kind]
  G5 --> G6[G6 传输<br/>一次性指令文件 + TTL + 读后删 + 空块覆盖]
  G6 --> G7[G7 失败与证据<br/>降级空块 / plugin record / 抽取隔离]
  G7 --> G8[G8 边界<br/>固定 chat·user:owner / 真实 E2E / 待校准]
```

### 分层记录

| 层 | 问题 | 当前 | 断点 / 补讲 | 复训 |
|---|---|---|---|---|
| G0 链路 | 一条 active 记忆从 gateway 到本轮请求经过什么 | 补讲后待复测 | 链路已讲（gateway → 指令 → 插件 pre-step）；未闭卷重述 | D1 |
| G1 资格 | 哪些记忆有资格进入候选；pinned / sensitive 怎么分流 | 补讲后待复测 | pinned「都会注入」漏了 active / scope / authority / sensitive 边界；已用反例补讲 | D1 |
| G2 检索 | FTS5 取多少、阈值卡在哪、no_hit 怎么判 | 补讲后待复测 | 能说出无关记忆挤出关键记忆；补数值例子：非 relevance 权重合计 0.55 | D1 |
| G3 排序 | 五因子各自量什么、为什么这样加权 | 补讲后待复测 | relevance 主信号；usage 是代理且 v1 未接线（1/(retrieved+2) 会惩罚高频注入），2026-12-05 决定权重置 0，当前有效为四因子 | D1 |
| G4 裁剪 | 去重 / 多样性 / 预算的先后与取舍 | 补讲后待复测 | 去重先于 subject 限流；单条超预算跳过不截断（截断改变语义）；高分大记忆放不下时低分可补位 | D1 |
| G5 格式 | 契约块与相关块怎么排、消息插在哪、来源怎么标 | 补讲后待复测 | 块头是软约束；确定性靠 source.kind / sensitive / scope 过滤；防执行靠权限层 | D1 |
| G6 传输 | 指令文件的生命周期与一次性语义 | 已实现（单测） | 一次性票据 + 投影 A 方案（核心 replace）；旧块替换事件与 trace 已接线 | D3 |
| G7 失败 | 失败如何降级；trace / 抽取隔离怎么证明 | 补讲后待复测 | 每个失败点都降级不阻塞；`store_timeout` 被复用为通用准备失败结果，靠 warn 日志区分；替换失败保留旧块 | D1 |
| G8 边界 | v1 固定了什么、哪些是待校准假设 | L3（1 次迁移重测） | v1 固定 chat / user:owner；权重 / 阈值 / 预算 / half-life / token 估算均为初始假设；真实 E2E 未跑；迁移题答对（scenario/profile 已在指令里） | D3 |

### 本次断点（2026-12-03/05）

- 把「用户证据只认 `kind==='user'`」误当成「抽取只读 user」；实际 assistant 文本也进 transcript，tool 不送。
- 误以为 pre-step 插到整个 prompt 最前会破坏前缀缓存；实际是追加在当前回合边界，旧前缀不变。
- 把全局 revision 当重写触发器；实际只做门闩，重写由 per-session 注入 id 集合决定。
- 以为投影必须先维护 per-session id 集合 / revision；实际直接读会话日志里仍在 surface 的旧块、按当前 store 状态重算行内容更简单，也天然覆盖 status / scope / sensitivity 变化。
- 2026-12-08：把 dsh `appendPluginRecord` 当成外部插件可用的写日志 API；实际它是 `packages/experimental/` 专用，且 `Session` 的私有字段 brand 检查要求插件与 harness 共用同一份 `@deepseek-ai/dsh-session` 模块实例——`link:` 进 profile 的插件解析仓库 copy，真实会话必抛 `Receiver must be an instance of class Session`，异常被插件的 best-effort catch 吞掉，单测（fake session）永远发现不了。教训：外部插件只用「实例方法 + 类型导入」，跨包运行时函数要验证模块实例一致性；关键路径的异常不能只 warn，E2E 必须断言副产品真的落盘。
- 通过证据：能推出 stale 检测按 per-session id；能选出 A（核心 replace）并说清 replay 理由；能回答替换内容由 gateway 算（插件无 store、单写者）。
- 本次覆盖 G0–G8；G8 迁移题答对；未做闭卷主图重画，按 0–5 仍多为 L3（提示下能做），未到 L4。

### 下次复训

- D1：闭卷重述 G0 链路 + A 方案（旧 seq / 替换内容 / sourceEventSeqs）。
- D3：G1–G5 摸底（资格 / 检索 / 排序 / 裁剪 / 格式）。

## 2026-12-06 三处分歧决议

- **0.35 阈值**：保留「相对本批最高分」语义。`memory-store.search` 的 FTS 分数按本批最高分归一化（最高分恒为 1.0），LIKE 回退恒为 0.5；常量由 `RELEVANCE_THRESHOLD` 改名 `INJECT_RELEVANCE_FLOOR`，避免被读成绝对相关性；补真实 store 单测固定「最高分恒为 1」。绝对阈值校准留 M4 有真实语料后做。
- **跨 run 幂等**：延后 v1.x。M2 只保证同次调用去重 + 进程内串行；失败重跑 / 手动重跑仍可能产生精确重复，由用户 review 兜底。将来若做，按 `source_ref` + 同 kind + 归一化内容做精确去重，不承诺改写 / 改写义去重。
- **usage 权重**：保持 0。`used_count` 没有写入方，启用只会惩罚高频注入；已有测试固定「不惩罚高频注入」，等 `[mem:id]` / 反馈信号接上再启用。
- 证据：`pnpm verify:full` PASS（67 files / 658 tests）；目标测试 95 passed（memory-store / memory-inject / eval-runner）。
- 2026-12-07 复核修正：① `memory-inject.md` §3 阈值条目统一为相对口径（原「0.35 约等于弱相关」与实现矛盾）；② 归一化单测改为按 raw BM25 重算期望比例，变异自证：实现改成「首位 1 / 其余 0.5」时测试失败（`[1, 0.5]` ≠ `[1, 0.5828]`）；③ `scripts/verify.ts` 加 preflight（`npm_execpath` 存在性 / PATH 上的 pnpm 可执行 / Node 主版本），环境漂移从 typecheck 的 `MODULE_NOT_FOUND` 变为可读报错，补 `scripts/verify-preflight.test.ts`（8 例）。证据：`verify:full` PASS（68 files / 666 tests；本机全局 pnpm shim 指向已删除的 `22.22.2-6`，验证经 workbuddy `22.23.4-6` corepack pnpm 运行）。

## 待验证 / 设计讨论

- 注入决策权：v1 由 gateway 规则决定（可测试 / 可复现 / 单写者 / 无额外模型调用），模型只决定「用不用」；LLM 自主检索（memory-as-tool）是合法替代，代价是多一次模型调用、延迟/成本、不可复现，且模型看不到全量记忆目录。用户提出「注入应由 LLM 决策」（2026-12-03），待评估是否作为 v2 工具。若走 LLM 工具，`MemoryInjectService` 的检索 / 排序 / 预算 / 格式化仍可作为工具实现，消失的是每轮自动触发与指令文件；pinned 契约可能仍需自动注入（模型不调用工具时会丢契约），更可能是混合方案。结论（2026-12-03）：pinned 保留自动注入，因此指令文件 + 插件送达路径保留；LLM 工具只替换普通记忆的检索 / 选择。
- 前缀缓存：插件把块插到本步 claim 的消息列表最前，dsh 再按顺序 append 到会话末尾（`dsh-agent-loop/src/agent.ts:470`），请求由完整历史构建（`buildRequest` → `deriveMessages`）。块是当前回合边界的新后缀，不改变旧前缀；块本身是新 token，缓存不了，是 token 成本而非缓存破坏。旧块留在历史里；若下一轮删旧块才会真正破坏前缀缓存。append-only 与上下文增长的取舍待评估。
- 时效性折中（2026-12-03 讨论）：请求组装层做投影，不改会话日志（日志仍 append-only，抽取 / 审计可回放）；只在「本会话旧块涉及的记忆」变化时重算，把前缀缓存破坏从每轮降为偶发。`memories.supersedes_id` 已存在（partial unique index），无需加列；投影沿链删旧 id。需要一个记忆 revision / 变更信号（gateway 是单写者，可在 store 状态变化时递增）；全局 revision 只做**门闩**（没变就跳过查询），不做重写触发器；是否重写由「本会话注入过的 id 集合」逐 id 比对决定（已确认）。投影只负责清理旧值；从未注入过的新记忆仍由每轮 `MemoryInjectService` 检索并追加新块。实现（2026-12-05，M2-3b）没有采用 per-session id 集合 / 全局 revision：每轮从会话日志读仍在 surface 的旧注入块（用 `surfaceOp: replace` 剔除已替换块），解析行内 id 逐个 `get`，按当前 store 状态重算行内容；内容没变就不写替换。这样不需要 revision 门闩，status / scope / sensitivity / pinned 变化都自然反映；代价是每轮多读一次日志、多查若干 id（块 ≤20）。
- dsh 投影机制（2026-12-03）：两条路。A. 核心 `user/message` + `surfaceOp: { op: 'replace', startSeq, endSeq }` 替换旧块：`user/message` 是已知类型，`replace` 是核心 surface 操作；日志保留旧事件，surface 折出替换后的消息，插件缺席也能正确 replay；插件只负责运行时 append 替换事件。B. 自定义 `SessionMessageProjection`（`@messageProjection`，示例 `image/offload`）：`project(event, context)` 返回按原 seq 键的不可变消息副本；但下游插件事件类型不在 `KNOWN_SESSION_EVENT_TYPES`，`validateStoredEvents` 要求 `ignorable: true` 才能读日志；插件缺席时 surface 折会跳过该事件、旧块保留（静默过期）。结论：v1 选 A——核心事件 + 核心 surface 操作，插件缺席也能正确 replay；不用自定义事件 / 投影注册；旧事件保留在日志，审计 / 抽取不受影响；代价与 B 相同（替换点后前缀缓存失效），只在记忆变化时发生。B 适合需要批量 patch 或能保证插件常驻的场景。分工：gateway 算 stale ids → 指令；插件 append 替换事件；日志 append-only。A 落地细节：插件 append `user/message` 替换事件，target 为旧块 seq（单条 node 时 startSeq=endSeq），`sourceEventSeqs` 引用旧 seq，内容为 gateway 算好的替换块；替换消息仍标 `source.kind='memory-inject'`。插件注入时 trace 记 message id，替换时按 id 在 surface 找 seq（seq 由 agent loop append 时分配，pre-step 里还拿不到）。落地任务卡见 [`tasks/2026-12-05-m2-3b-memory-stale-projection.md`](tasks/2026-12-05-m2-3b-memory-stale-projection.md)（已实现 2026-12-05，单测；真实会话 NOT RUN）。实现修正：旧块 seq 由 gateway 从日志事件直接取得，不需要按 trace 的 message id 反查；插件 append 前校验 seq 仍在 `session.surface.nodes`、事件 id / `source.kind` 匹配。注入 trace 的 `message_id` 只做观测。
- 旧注入块的时效性：块 append 进会话历史后不会删除，行内只有 `[id] kind: content`，没有 `updated_at` / status；`source.kind` 是给 harness 的，模型看不到。模型可能把过期记忆当当前事实。v1 已处理（M2-3b）：请求组装层用核心 `surfaceOp replace` 把本会话旧块投影成当前状态，日志仍 append-only；实现按当前 store 状态重算旧块行（不重新检索、不维护 revision），失效行删除、变更行重写。曾评估的候选缓解与代价：行内带 `updated_at` 是可比信号，但 `status` 是注入时快照，旧块不会追溯变成 superseded；时间戳只说明谁更新，不说明谁取代谁；pinned 100 token 预算需压缩格式。只保留最新块会丢过去 query 的相关记忆（检索是每轮 query 特定的）；按 memory id 去重只能去掉同一条记忆的重复注入——supersede 是新 id + `supersedes_id`，旧 id 不会被 id 去重掉，要沿 supersede 关系删旧值。更可靠的是请求组装时维护当前状态视图（只保留最新块 / 沿 supersede 链删旧值），代价是改写历史会破坏前缀缓存。块头「可能过时」只是概率提醒，不是可执行依据。
- usage 因子 v1 退化（2026-12-05 处理）：`used_count` 未接线、`feedback_score` 默认 0，`usage = 1/(retrieved_count+2)`；未注入过 0.5，注入 1 次 0.333，5 次 0.143。高频注入反而低分，等于「注入频率惩罚」，不是有用性信号。决定 B：v1 把 usage 权重置 0，排序只用 relevance / importance / recency / subject；`[mem:id]` 解析与 `used_count` 接线（A）仍延后，接上后再启用。代价：暂时没有「用过更好」的信号。
- 可观测性缺口（2026-12-05 处理）：`limitPerSubject` 的 `dropped` 原来没进 `budgetDropped`；现在 `result` 新增 `diversity_drop`（同 subject 裁剪）与 `prepare_failed`（gateway 准备失败兜底），`budget_drop` 优先于 `diversity_drop`。
- 抽取输入边界：`buildExtractTranscript` 已送 `user/message`（`source.kind` 缺省或 `user`）与 `assistant/message` 文本；tool 结果 v1 默认不送（降噪 + 缩小敏感面），模块文档标为「是否补回待验证」。`origin='user_stated'` 要求至少一个来源指向 user 消息；只引 assistant 的降级为 `inferred`。用户提出 tool / assistant 产物也可能值得记忆（2026-12-03），待用真实语料验证。
- 「临时拒绝」与「永久拒绝」是否要分开：用户提出「这周不能、下周可以、再下周又不行」。v1 用带时间的 event + supersede 表达变化；tombstone 只表示永久拒绝。若真实使用中「状态有效期」常见，再评估 `valid_from/valid_to`（v1.x），不提前实现。
- `lift_rejection` 目前只有 store 接口，CLI / RPC 未暴露；用户改主意时还没有产品入口。
- 转正 / 注入权重 / 阈值 / 预算均为初始假设，待真实使用数据校准。

## 对外写作素材

- 主张候选：记忆不是「抽了就注入」，中间有转正、证据、scope、预算四道闸。
- 我的证据：store + extract + inject（含旧块投影）已实现，68 files / 663 tests（2026-12-07）、`verify:full` PASS；注入目标集 9 files / 87 tests；真实模型抽取 / 注入 E2E NOT RUN，真实会话旧块替换 NOT RUN。
- 读者问题：为什么 candidate 默认不注入，而不是先用了再说？
