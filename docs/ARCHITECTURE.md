# Marvis PA · 架构设计

> 框架、架构、模块、数据设计。总纲见 `../README.md`，方法论出处见 `METHODS.md`，里程碑实施见 `PLAN.md`。
> 状态：v0.7（2026-11-25。v0.6 profile-serve 边界与 L3 推送规则收尾；v0.7 文档治理：分层标题与模块速查标注单一源）。改动纪律：架构级改动在此文件留决策记录（日期 + 理由 + 教材来源）。

---

## 1. 设计原则（每条都有出处）

| # | 原则 | 出处 | 落在哪 |
|---|---|---|---|
| P1 | **Harness 是实验科学**：设计决策靠对照实验，不靠「好 idea」 | MiniMax Code Ronny | 评测层贯穿；M2 起每个模块改动跑回归 |
| P2 | **Context 治理是核心命题**：内存宝贵，上下文也宝贵，防爆炸且不掉完成率 | Ronny | 记忆层注入预算、会话压缩 |
| P3 | **信任倒金字塔**：逻辑落代码 / schema / 类型 / 测试，不落 prompt 和文档 | Lauren Tan | 记忆与评测规则全部代码化；prompt 只留人格与语气 |
| P4 | **主动服务的前提 = 准确的 Context** | Persom 撞墙教训 | 里程碑顺序：记忆层（M2）先于主动性（M3） |
| P5 | ~~教材不当基座~~ → **地基用 dsh，主讲点自研**（2026-11-23 改判）：harness 地基（主循环/会话/工具/插件内核）用 DeepSeek Harness 本尊；记忆层、coach 场景层、评测层全部自研——格在五件套，不在地基 | 主人改判：自研盲区是「自己不知道自己不知道」；框架缩时间 + 学业界最强设计；深度靠源码级挖掘（`AGENTS.md` 学习协议） | dsh 为基座；记忆/coach/评测零外包 |
| P6 | **一切皆事件**：JSONL 事件日志是唯一真相，状态是投影 | pi 会话树（翻阅本 §20） | 会话 / 任务 / 记忆变更全走事件日志 |
| P7 | **预算 / 超时 / 降级内建**：「8 轮上限 ≠ 费用上限」 | framewise 评审教训 | `plugin/budget-guard` 挂 dsh 事件钩子：单轮步数 / 时间 + 每日 token；80% 预警、100% 停止；不改内核；模型降级 M1、压缩 M2 |
| P8 | **外部动作先问再做**：读大胆做，写受控；发给别人 / 新通道 / 敏感内容必须确认，授权内推给自己 = 自动 + 日志 | SOUL.md 约定 | 工具权限三级（§5） |
| P9 | **一切皆插件**：内核无特权，记忆/画像/调度/推送/评测全是插件；`apply(ctx)` 注册服务、事件、可逆效果，卸载即还原；每个包可独立消费、独立发布 | dsh（Cordis 插件树、记忆类是插件市场最大族）、pi（monorepo 包独立消费） | 目录结构 = packages/* ；插件边界 = 包边界（§3） |
| P10 | **本地优先，云就绪**：v1 主数据在本地自有设备（SQLite + JSONL），每日全量备份；需要远程 / 7×24 时同一镜像上云（Turso + Caddy），数据可导出、不被平台锁定 | 2026-11-25 主人改判：v1 主动性是拉取式，7×24 云在线不再是前置；云作为可选部署保留 | 部署形态（§2）、D11 |
| P11 | **方法论即需求文档**：产品机制必须能指认经典出处（精准努力卡片/毛选工作方法/费曼/Dan Koe），没出处的标「假设，待验证」；功能与方法冲突时改功能 | 2026-11-23 主人要求（「都要有依据，不凭空想象」） | `METHODS.md` 全文；`coach/*` 模块的行为规则 |

## 2. 总体架构（分层 + 一条横贯线）

```
┌─────────────────────────────────────────────────────────────┐
│ 接入层    CLI(M0/M1) + Web(M1) ──→ IM/移动端(v1.x)            │
├─────────────────────────────────────────────────────────────┤
│ 网关层    Hono BFF · 会话索引 · SSE · 单用户鉴权（本地优先）    │
├─────────────────────────────────────────────────────────────┤
│ Agent 核心 【dsh 提供】主循环(turn/step) · 工具 · 会话日志      │
│           【自研插件挂上去】预算守卫 · 记忆 · coach · 调度 · 评测  │
├─────────────────────────────────────────────────────────────┤
│ 场景层    coach/goals · coach/dispatch · coach/review          │
│           （陪跑循环：目标→障碍→派单→检验→复盘，规则有经典出处）  │
├─────────────────────────────────────────────────────────────┤
│ 记忆层    工作记忆(压缩) │ 情景记忆(事件) │ 语义记忆(事实/偏好)  │
│           │ 程序记忆(工作流/方法) ＋ 提取钩子 ＋ 注入策略       │
├─────────────────────────────────────────────────────────────┤
│ 主动性引擎 调度器(cron) · 事件总线 · 时机判断 · 推送通道        │
├─────────────────────────────────────────────────────────────┤
│ 基础设施  SQLite/Turso · JSONL · Docker · CI/CD · Caddy       │
└─────────────────────────────────────────────────────────────┘
   横贯：评测与观测（轨迹采集 → 回归集 → 命中率/A/B → 面板）
```

**部署形态**（本地优先 + 云就绪，2026-11-25 改判）：

```
本机（v1 主）                          云端（可选，M1.5+）
┌──────────────────────────┐        ┌───────────────────────────┐
│ CLI / Web → Hono gateway  │        │ 同一镜像 + Caddy TLS       │
│ dsh + 自研插件            │ ──导出→ │ Turso / SQLite volume      │
│ SQLite + JSONL + backups │        │ 远程 / 7×24                │
└──────────────────────────┘        └───────────────────────────┘
```

- v1 主数据在本地自有设备：**主动性是拉取式（打开即见），不需要 7×24 云在线**；本地 Docker 没有公网暴露，备份简单。
- 云就绪：同一 Docker 镜像 + 环境变量切换（Turso / Caddy TLS / 单用户密码），不重写代码；需要手机随时访问或 7×24 时再上 Lightsail。
- 本地远程访问用 Tailscale / Caddy，不直接暴露公网；数据全量可导出，云不是前置。
- 开放接口（MCP/HTTP）仍是「可携带」的技术形态：v1.x 先本地 stdio MCP，HTTP 只读后补；任何 Agent 经 scope token 授权调用；`sensitive` 不返回（D12）。

## 3. 模块清单

**目录结构 = monorepo：`plugins/*`（dsh 插件，可发布到 dsh 生态）+ `apps/*`（cli、web、gateway、im-bot 客户端）+ `packages/*`（共享库）。** 内核 = Cordis 本尊（dsh 提供），我们写的全部是插件与客户端。

**地基（dsh 提供，不自研；深度靠源码级挖掘）**：插件内核（Cordis）、Agent 主循环（turn/step、三重预算挂我们的守卫插件）、会话（仅追加事件日志 + deriveMessages 投影 + fork/回放）、工具注册（schema 自动进提示词）、模型适配器（多 provider）、MCP client、审批策略。源码教材：官方仓库 58 个能力包 + 《深入浅出 DeepSeek Harness》连载。

**我们的插件（自研，全部以 `dsh-plugin` 形态可独立发布）**：

> 一页速查；职责 / 决策的规范版本在 [`modules/`](modules/)，里程碑以 [`PLAN.md`](PLAN.md) 为准。

| 模块 | 职责 | 关键技术决策 | 教材 | 里程碑 |
|---|---|---|---|---|
| `plugin/memory-store` | 记忆存储：四类记忆（见 §4）、CRUD、FTS5 检索 | 本地 SQLite 主（Turso 云可选）+ FTS5 先行；向量检索 v1.x 评估后补 | MemGPT、奶龙（SQLite+FTS5+重要性评分） | M2 |
| `plugin/memory-extract` | 抽取：session_end / 手动 / 启动补跑；四类记忆 + evidence | 不决定状态；`user_stated` 可直接 active；去重 + 冲突提议；`sensitivity`；`source_ref` 可回溯 | Joye、Persom、Inno Agent（持久事实走工具写入） | M2 |
| `gateway/api` | Hono BFF：会话索引、SSE、单用户鉴权、静态 Web；CLI/Web 的唯一入口 | **Hono**（轻、TS 原生、SSE 支持好）；本地优先 127.0.0.1，远程 Caddy TLS；SSE 优先于 WebSocket | 奶龙 AgentHub（SSE 参考）、Hono 官方文档 | M0 骨架 / M1 完整 |
| `cli` | 命令行入口：对话、quick capture、today/evening；流式渲染 | 壳要薄：全部逻辑走 gateway；本地/远程同一 API；不内嵌业务逻辑 | Aider（终端交互体验）、pi-tui | M0/M1 |
| `apps/web` | Web SPA：聊天 / 今日计划 / 周检 / 面板；由 gateway 托管静态文件 | React + Vite + TS；PWA 后补；不做第二套服务 | React / Vite | M1 |
| `packages/shared` | 客户端共享协议：JSON-RPC 类型与错误码、dsh seq / SSE 解析辅助 | 只放纯类型与纯函数；gateway / CLI / Web 共用，运行时零依赖 | — | M1 |
| `channel/im` | **IM / 移动端入口（飞书、微信、自有 App）**，v1 不做 | 通道 adapter 抽象保留；v1 只做 CLI/Web 拉取式投递 | Inno Agent（未来参照） | v1.x |
| `plugin/memory-inject` | 注入：按场景召回 active、排序、分场景 token 预算 | 去重 + 时间衰减 + 重要性；硬上限（P2）；挂 `agent.inject()` | Joye（去重+时间衰减注入）、dsh 上下文注入机制 | M2 |
| `plugin/profile-serve` | **画像与上下文开放接口**：本地 stdio MCP 先行，HTTP 只读后补；任何 Agent 经授权调用 | scope token（本地也验）；先 4 个只读 tool；`sensitive` 一律不返回（D12） | Persom（Personal Database 供别的 Agent 调用）、Goose（MCP 落地参考） | v1.x |
| `plugin/mastery` | **掌握度模型**：知识点掌握状态、断点、成长轨迹（第三类记忆公民） | 状态机 + 证据计数；**L1 判定 = 闭卷复述通过**（费曼），「看过/收藏」不产生掌握度；与记忆库同库存储、独立 schema | 2026-10-27 笔记（「没人存你练到哪了」）、费曼 | M2 |
| `plugin/coach-goals` | **陪跑循环属主**（产品主角）：目标录入协议（拒收不可判定目标、三前提检查、挂身份+反愿景）、现状盘点（没有调查就没有发言权）、障碍清单（每周一个主要障碍）、策略生成器（每个动作挂障碍 id） | 目标/障碍/关键结果独立 schema；规则代码化不落 prompt（P3）；方法出处见 `METHODS.md` §1.1/1.2/1.4/1.7 | 精准努力 jy-1/2/7、矛盾论、Dan Koe 战略七原则、逆向设计 | M2 后半 |
| `plugin/coach-dispatch` | 派单：每日 ≤3 件、1 件要事（集中兵力）；每条带预估分钟数 + 预写障碍；issue 实验以 `issue_id` 进派单，不绕过上限 | 派单格式即数据格式，验收靠晚上对照（完成/估时偏差/障碍猜中） | jy-14、集中优势兵力 | M3 |
| `plugin/coach-review` | 周复盘与跟进：检验「推进了没有」→ 归因三查 → 拖延分诊 → 阈值效应判效（换方法不换目标）→ 时间四分类统计；错题本（同类三次升级规则）；效果乘法公式周诊断 | 复盘走六步（对目标→回顾→圈错→析因→配解法→记录）；AQAL 四象限用于问题诊疗的根因广度 | jy-10/11/15/16/18/19、实践论/持久战、Dan Koe AQAL | M3 |
| `plugin/proactive-scheduler` | 调度器：cron 任务（早计划 / 晚三对照 / 周检 / issue / 掌握度）、入队 CLI/Web inbox、持久化、错过补偿 | 基于 `ctx.jobs` + 自有持久化（dsh 提供触发，我们管任务状态与补偿） | iaieye（每日管线）、dsh task-board 插件 | M3 |
| `plugin/proactive-timing` | 时机判断：现在推还是攒着；免打扰策略；采纳率反馈闭环 | 规则起步，数据够了再模型化；推送采纳率入库 | Persom（不打扰原则） | M3 |
| `plugin/eval-harness` | 评测：离线回归集、记忆命中率、A/B 盲评、LLM-as-Judge | 评测集版本化；判定器独立于被测对象（RuleArena 基因）；兼作 dsh 版本升级回归门 | 深信服简历（BadCase 归因→回流）、promptfoo | M4 |
| `plugin/eval-traces` | 观测：会话事件日志增量采集 → Turso → 查询面板 | dsh 轨迹本身就是仅追加事件流，直接消费 `session/event` | Joye（轨迹面板）、dsh Trajectory、蚂蚁 LoongSuite | M4 |
| `infra` | Dockerfile、CI/CD（GitHub Actions）、本地 Docker 优先、云部署（Lightsail，M1.5+）、每日备份 | 同一镜像本地/云；状态外置（SQLite/Turso 卷）；Caddy TLS；云原生四判断 | 云原生 PDF（全链路：设计/交付/运行/治理） | M1 起 |

**显式不做的模块**（防 scope creep）：多 Agent 编排（v1 单 Agent + 工具）、code mode 工具编排（Ronny 的 QuickJS 实验 / dsh PTC 模式，v1.x 观察）、向量检索（FTS5 不够用时再评估）、通用 API 网关 / 模型网关 / 聊天产品当底座（Kong、LiteLLM、Open WebUI 等，v1 不引入；见 `modules/gateway.md`）。

## 4. 数据设计（草案，M0/M2 落地时细化）

### 4.1 会话事件日志（dsh 仅追加事件流）

dsh 提供会话日志、回放与 fork；下面的 JSONL 仅用于说明「事件是真相、上下文是投影」，不是自研文件格式；字段以 dsh 实际 schema 为准（M0 读源码校准）：

```json
{"id":"evt_01","ts":"...","parent":null,"type":"user_msg","content":"..."}
{"id":"evt_02","ts":"...","parent":"evt_01","type":"assistant_msg","content":"...","usage":{"in":1200,"out":300},"model":"..."}
{"id":"evt_03","ts":"...","parent":"evt_02","type":"tool_call","tool":"memory_search","args":{...},"result_ref":"evt_04"}
{"id":"evt_05","ts":"...","parent":"evt_02","type":"fork","note":"分支：换方案重试"}
```

- 模型上下文 = 从某叶节点到根的事件投影（可裁剪），**所见 ≠ 全部**。
- 崩溃恢复 = 重放日志重建状态；fork 只能在回合边界（dsh 的设计约束，翻阅本 §20）。

### 4.2 记忆条目（SQLite 表 `memories`）

四类记忆、`memory_evidence`、`origin`/confidence、candidate 生命周期、A 方案取代、`sensitivity` 与导出规则，以 [`modules/memory-store.md`](modules/memory-store.md) 为准；本文件不重复 DDL。

### 4.3 任务与推送（M3）

任务 / 触发、推送授权与推送日志的 schema 归 `modules/proactive.md`（`push_authorizations` / `push_log`）；本文件不重复 DDL。采纳率是时机判断模型的训练数据。

### 4.4 评测资产（M4）

`eval_sets` / `eval_runs` / `badcases`、judge、regression gate 以 [`modules/eval.md`](modules/eval.md) 为准；本文件不重复 DDL。**回归测试必须变异自证**（RuleArena 教训：hit/miss 合并写 sum 不幂等的事故）。

## 5. 安全与权限（柱子一）

| 级别 | 例子 | 策略 |
|---|---|---|
| L1 读 | 搜库、读文件、查记忆 | 自动执行，记日志 |
| L2 写（受控） | 改记忆条目、建任务、写本地备份 | 批量写需预览 diff；记忆确认权在人 |
| L3 外部动作 | 发给别人的推送 / 邮件、新通道、敏感内容、任何出本机的动作、开放接口的写操作 | **必须先问**，附完整预览；绝不自动 |

- 推送给自己的 CLI/Web inbox 属于 L2：常驻授权内自动排队 + 记 `push_log`；超出授权类别 / 窗口、或 `sensitive` 内容升级 L3，先问（`modules/proactive.md` §5）。

数据分级与可控性（本地优先下的柱子一）：v1 主数据在**本地自有设备**（SQLite + JSONL），密钥自持；全量每日备份；云端可选（同一镜像 + Turso + Caddy TLS），不是前置；开放接口默认只读、分 scope 授权。可控性由「所有权 + 可导出 + 权限分级」保障。

敏感记忆（`sensitivity='sensitive'`）只本地、默认不进 eval、导出默认脱敏；不发给第三方。

## 6. 关键技术决策记录

| # | 决策 | 选项与理由 | 日期 |
|---|---|---|---|
| D1 | ~~会话存储 = pi 式单文件会话树~~ → **用 dsh 会话日志（仅追加事件流 + 回放/fork）**（2026-11-23 随 D10 改判） | harness 地基交 dsh 后会话存储随之交出去；pi 式单文件树降级为研读素材（翻阅本 §20 笔记保留），不再自研 | 2026-11-22→23 |
| D2 | 检索先 FTS5 后向量 | 个人语料量级下关键词检索够用且可解释；向量引入 embedding 成本与黑盒性，v1.x 用数据说话 | 2026-11-22 |
| D3 | 记忆提取 = 钩子自动 + 人工可编辑 | vs 全自动黑盒：可解释可纠正是主讲点；vs 全人工：坚持不下来 | 2026-11-22 |
| D4 | ~~云端只存派生物~~ → ~~云优先，本地每日全量备份~~ → **本地优先，云就绪**（2026-11-25 D11 改判） | 2026-11-22 云优先的理由是 7×24 主动性；2026-11-25 通道改为 CLI/Web 拉取式后，7×24 不再是前置；本地优先降成本/暴露面，同一镜像保留上云路径 | 2026-11-22→25 |
| D5 | 单 Agent + 工具优先 | Anthropic《Building Effective Agents》：能 workflow 不 agent，能单 agent 不多 agent；多 Agent 编排是 v1.x 之后的事 | 2026-11-22 |
| D6 | 推送时机先规则后模型 | 冷启动没有采纳率数据，规则（免打扰时段、每日上限、攒批）先行 | 2026-11-22 |
| D7 | **一切皆插件，内核无特权**（2026-11-22 晚新增） | dsh Cordis 实证：模型/工具/会话/主循环全是插件，卸载即还原；pi 实证：monorepo 包可独立消费。记忆/画像/评测全是插件 = 每个模块能单独发布、被别的 Agent 调用 | 2026-11-22 |
| D8 | **画像/上下文以 MCP+HTTP 开放**（2026-11-22 晚新增） | 「可携带」的技术形态；Persom 同方向验证；只读起步、分 scope 授权 | 2026-11-22 |
| D9 | **陪跑循环独立成 `coach/*` 模块族，行为规则全部有经典出处**（2026-11-23 新增） | 补结构缺口：产品主角（目标→障碍→派单→检验→复盘）此前无属主模块；规则不落 prompt 落代码与 schema（P3），出处挂 `METHODS.md`（P11） | 2026-11-23 |
| D10 | ~~harness 维持自研~~ → **harness 用 dsh（DeepSeek Harness）本尊**；Node 升 24+；Hono；推送飞书/微信（2026-11-23 主人两轮拍板） | ① 改判理由（主人）：自研盲区是「自己不知道自己不知道」；框架缩开发时间 + 直接学业界最强设计，深度靠源码级挖掘（`AGENTS.md` 学习协议·费曼判据）；② dsh vs pi SDK：我们的 P9「一切皆插件」本来就是 dsh 理念的山寨，用本尊；插件可发布到真实生态（百天 1.2 万插件市场）= 项目第一次有分发出口；58 个能力包当源码教材；官方教程有 learning-coach 示例；③ 代价接受：Developer Preview 有 breaking changes → 锁版本 + 升级前跑 eval 回归（正好给评测层真实用例）；重 → sdk-minimal profile 起步；④ Node 24+ 跟随 dsh 要求；⑤ Hono：轻、TS 原生、SSE 好；⑥ 推送：飞书为主、微信备选（Inno Agent 验证），Telegram 需代理弃用（2026-11-25 通道改判：v1 CLI + Web，飞书/微信/移动端延后，见 D11） | 2026-11-23 |
| D11 | **本地优先，云就绪；v1 入口 CLI + Web；gateway 用 Hono 薄 BFF，不用开源网关产品**（2026-11-25） | ① v1 主动性是拉取式（`modules/proactive.md`），7×24 云在线不再是前置；本地 Docker 无公网暴露、无 AWS 账单、备份简单；② 同一镜像 + 环境变量可上 Lightsail/Turso，云作为 M1.5 可选项，不重写；③ 入口：CLI 做 chat/quick capture/today/evening，Web 做 dashboard/review，飞书/微信/移动端延后；④ gateway 是应用 BFF，不是模型网关/API 网关；Open WebUI/LibreChat/LobeChat 的数据模型与 coach 状态不匹配，LiteLLM/Kong/Keycloak 对单用户过重；用 Hono + Caddy + 开源库，不引入网关产品 | 2026-11-25 |
| D12 | **profile-serve 只读开放，本地 stdio 先行**（2026-11-25） | ① 消费方是 Claude Code / Codex 等本机 Agent，stdio 接入成本最低；HTTP 只读后补；② `sensitive` 一律不返回——本地 Agent 的模型仍是第三方，不做「本地就放行」的例外；③ 独立 scope token（`profile:read` / `memory:read` / `mastery:read`），本地也验，可撤销；④ 先 4 个只读 tool（`get_profile` / `get_goal_context` / `search_memories` / `get_mastery`），不加写工具；实现细节 M1.5 前定 | 2026-11-25 |
