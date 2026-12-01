# Marvis PA · 竞品与参照调研

> 「陪跑/教练/agent 陪伴」赛道的产品与开源项目扫描。每条带来源与核实日期；借鉴点直接挂到模块/里程碑。
> 状态：v1.1（2026-12-01，新增 §6 记忆层专项）。前序调研（Muse/Cue/Dots/Today/iaieye/Persom/Joye/mem0 等）见 `README.md` §3 与会话记录，本文件只收**陪跑赛道**的新一轮扫描与 M2 记忆层调研。

---

## 0. 一句话结论

**「陪跑」赛道不是空的，但它分两层：问责层（提醒你坚持）已有人做，检验层（验证你前进）仍然空着。** 我们的格从「没人管目标进度」收窄并加深为：**唯一做检验层陪跑的**——掌握度证据、障碍×解法、每周可判定检验、方法论底座、评测回流，五件套没有任何一家凑齐过两件。

## 1. 商业产品（问责层陪跑）

| 产品 | 做什么 | 它的上限（=我们的空间） | 来源 |
|---|---|---|---|
| **Coach Call AI**（coachcall.ai） | 最直接的竞品：AI 问责伙伴，每日 WhatsApp 三次签到 + 每周定时电话；记住进展、**反驳借口**、自动提取里程碑时间线、可选教练风格（温和/严厉） | 管「坚持」不管「学会」：没有掌握度概念、没有障碍×解法、没有检验标准（里程碑=「你说过做完了」不是「验证过你做到了」）；黑盒 SaaS，记忆不可导出；无方法论底座 | aitoolnet/toolify 产品页，2026-11-23 |
| **Rocky.ai** | micro-coaching：每天几分钟反思提问 + 目标跟进 + 习惯追踪；ICF 教练框架；企业 white-label 是主营收 | 通用 coaching 话术，无断点/掌握度模型；跟进的是「目标」不是「障碍」；无检验闭环 | rocky.ai 官网 + mentorist.app 对比文，2026-11-23 |
| **Mindsera / Rosebud** | AI 日记 + 思维框架 + 每周模式报告 | 反思工具，不派单、不检验；周报复盘是「模式描述」不是「障碍归因」 | 同上 |
| **Mentorist** | 700+ 非虚构书籍 → 每天一个洞察 + 一个「现在就做」动作 | **「书→每日一步」是我们诊疗场景「推荐名著→改进方法」的正面参照**；但它的书库是通用的，不挂个人障碍和记忆 | mentorist.app，2026-11-23 |
| **Purpose**（Mark Manson 联创） | AI mentor 个人成长，「从上次结束的地方继续」 | 连续性=对话连续，不是目标连续；无检验 | 同上 |
| **Timeless AI** | 卖点：「不了解你的 coach 只能 coach 陌生人」——用你自己的判断历史建 coach | 方向与我们同向（个性化记忆是教练的前提），佐证记忆层是底座；但它无掌握度、无检验、黑盒 | timeless.ai，2026-11-23 |
| 企业级：BetterUp / CoachHub AIMY / Valence | 真人教练 + AI 补位，企业买单 | 证明「AI 教练」需求真实且有预算；个人市场反而没有同等级产品 | smartkeys.org 横评，2026-11-23 |

**商业侧规律**：全部停在「问 → 答 → 提醒 → 鼓励」的问责层；**没有任何一家公开效果指标**（留存除外），没有任何一家做「掌握度证据」。

## 2. 开源项目（最近的邻居们）

| 项目 | 是什么 | 借鉴点（挂模块） | 与我们的差异 |
|---|---|---|---|
| **Inno Agent** ⭐1.5k（TS，pi SDK，MIT，活跃维护中） | **最近的邻居**：单人学习陪伴 agent。三层记忆——L1 学习者画像（目标/知识状态/误解/偏好，**可查看可编辑，禁止无证据标签**）/ L2 原生 Wiki（BM25+知识图谱）/ L3 会话召回（SQLite FTS5，阈值门控）；自然语言 cron；飞书/微信 IM；Electron+Web+CLI 三端 | ① 记忆按生命周期分层（L1/L2/L3）——比我们四类记忆多了「生命周期」视角（M2）；② **持久事实写入工具而非回复**——个性化可追溯（P3 同构，M2 提取钩子直接抄原则）；③ 阈值门控的跨会话检索（memory/inject）；④ 三端共享同一 runtime state（M1 架构参照） | 它是**教学导向**（误解诊断、练习生成、复习调度——把 agent 当老师）；我们是**陪跑导向**（目标→障碍→检验——把 agent 当教练）。它没有：掌握度证据标准（费曼判据）、障碍×解法策略生成、每周可判定检验、评测回流、方法论底座。**它的 README 本身也承认：教育场景的价值在个性化讲解，没提检验** |
| **Study Senpai**（本地优先，Discord/Web/iOS） | AI 学习陪伴：长期记忆分层、主动关怀（深夜安静模式+节奏管控）、学习目标追踪（紧迫度自动计算）、**SM-2 间隔复习**、成就系统、**记忆治理（健康度评分、候选记忆人工审核）**、关系图谱可视化 | ① **SM-2 算法**——复训 1-3-7-14 的算法化参照（M2 mastery）；② **候选记忆人工审核队列**——与我们 extract 的 candidate 状态设计一致，互相印证（M2）；③ 记忆健康度评分（M4 面板指标候选）；④ 深夜安静模式（M3 免打扰） | 陪伴+复习工具，无目标陪跑循环、无检验标准、无评测 |
| **SAKU**（自进化框架，Markdown 记忆） | 每晚反思写日记、自主调研、沙箱验证假设、主动发起对话；人格=genome.md；**growth 目录按周存快照** | ① **周快照对比法**——作者原话「自进化喊得响、拿证据难」，用每周快照让「在变」可验证：这正是我们评测面板的民间版本，证明「拿证据」是真痛点（M4）；② Markdown 纯文本记忆的人类可读性（我们的可导出备份同思路） | 无人格化目标系统；「自进化」无指标——它自己也承认 |
| **昔涟 xilian**（Python，情感陪伴） | PAD 情感模型+情绪惯性衰减、情景记忆向量检索、**遗忘曲线**、用户画像、每日自传体、**每周反思**、15 分钟粒度提醒检查 | ① **遗忘曲线用于记忆衰减参数**（memory/inject 时间衰减的算法参照，M2）；② 每周反思自动生成（coach/review 的素材，M3）；③ 15 分钟粒度提醒检查（scheduler 的 tick 设计，M3） | 情感陪伴，不管目标；向量检索我们暂缓（D2） |

## 3. 对定位的修正（已落 README §3）

1. **旧表述**：「没有产品对『你的目标进度』负责」——**不准确了**。Coach Call AI、Rocky.ai 都在做。
2. **新表述**：陪跑赛道分两层。**问责层**（提醒/签到/鼓励/反驳借口）已有商业产品，但它们对「坚持」负责；**检验层**（你到底前进没有——掌握度证据、障碍归因、方法判效）空着。Coach Call 会打电话催你，但它永远不会发现你「有资料没练 ≈ 没练」。
3. **Inno Agent 是路线验证也是最大参照**：它用 pi SDK + TS + 三层记忆 + FTS5 + 主动调度跑通了「单人长期陪伴 agent」并拿到 1.5k star——我们选的技术路线（TS/自研记忆/FTS5/单用户）被独立验证。同时它的空白（教学导向、无检验、无评测）就是我们的格。
4. **五件套判定**：掌握度证据 + 障碍×解法 + 每周可判定检验 + 方法论底座 + 评测回流——全部产品/项目里没有任何一家凑齐两件。这是我们的「凭什么」最终版。

## 4. 可直接抄的设计清单（按里程碑）

- **M1**：Inno Agent 三端共享 runtime state 的架构；Docker 布局（config/data/skills/workspace 四个 volume 分离）
- **M2**：Inno Agent 的 L1 上下文包每轮注入格式 + 「持久事实走工具写入」；Study Senpai 的候选记忆审核队列 + SM-2 复习算法；昔涟的遗忘曲线衰减参数
- **M3**：Coach Call 的「签到窗口+教练风格可选」（推送时机+人格层参照）；昔涟每周反思；Study Senpai 深夜安静模式
- **M4**：SAKU 周快照对比法（「确实在变」的可视化）；Study Senpai 记忆健康度评分
- **诊疗场景**：Mentorist 的「书 → 每日一步」拆解方式（推荐名著必须拆出可执行动作，jy-5 同款）

## 5. 待办

- [ ] Inno Agent 源码精读（M0 开工前）：重点看三层记忆的 schema、工具写入路径、cron 调度实现——它可能就是最好的 M0/M2 教材，比 mini-swe-agent 更贴我们的形态
- [ ] Coach Call AI 实际体验（注册免费层，感受「问责层」产品的体验天花板，找它让人烦的点 = 我们的不打扰原则的反例库）

---

## 6. 记忆层专项（M2，2026-12-01）

> 触发：朋友反馈 + 2026-12 调研。证据等级：**A** = 官方文档 / 代码 / 实测；**B** = 项目 README / issue / 论文摘要；**C** = 二手转述 / 未复跑。本节的数字除非标 A，否则按 B/C 看待。

### 6.1 一句话结论

**记忆的胜负手是治理，不是召回。** 朋友们的体感——模型乱记、一次性信息升共识、无关记忆被 cue、多工具割裂——指向同一组缺口：写入权限、纠错闭环、注入节制。行业证据：Agent Memory Atlas 审了 911 个系统，只有 88 个有 rejected-value tombstone；GEM 论文把长期记忆定义为 state trajectory，四个算子缺一不可；Always-On Agents 编码 435 篇后指出 audit / forget / rollback 是短板。我们先补 schema 级地基，再谈向量 / 图谱。

### 6.2 项目分层：它们不在同一层

| 项目 | 实际是什么 | 可抄 | 别照搬 |
|---|---|---|---|
| **billion-context** | 上下文**压缩代理**：100K 窗口跑月级会话，三层折叠、可还原、`search_context` 关键词检索；无租户 / 无认证；Atlas 判 0/7 memory mechanisms（B） | 分层压缩、可逆展开、按增长门控 | 它不是记忆库；跨会话只凭 id，无 user/project 隔离。放 M2 compaction 试验，不进 memory-store |
| **LongMemory** | 本地优先的**治理型记忆引擎**：SQLite + Hydrograph；chat_memory / skill / llm_wiki / code_graph；`draft→candidate→approved→deprecated→archived`；decay/reinforce；tenant/user/team/role/agent scope（B） | 资产生命周期、scope、审计、显式 decay | 概念面过大、ACL 复杂、全量 benchmark 未公布（只有 33 题样本 81.82%）；借设计，不借依赖 |
| **Magpie** | 本地**模型路由网关**（一个入口给所有 agent 换模型 / 额度），记忆是指令共享的一个 feature；Markdown+YAML；`scope=global/project:git-remote/agent`、`kind=profile/preference/rule/fact/procedure/episode`、`origin=user/agent/inferred`、`status=active/candidate/archived/superseded`、`pinned`（A/B） | 最接近我们的数据模型；project scope 用 git remote；`pinned` / `rule` 层；关键词 + 可选本地向量 RRF | MCP save **立即 active**（issue #7517 正在改成默认 candidate）；纯文本 / 单机，离开 Magpie 的 agent 用不上 |
| **Orca** | **没有已交付的跨工具统一记忆**：stablyai/orca 的共享记忆 issue #24959 当天 closed as not planned；Orca 产品实际是「每 bot 文件记忆 + 夜间整理」；brightskye/orca 是早期 cross-agent memory（仅 Codex、0 stars、无 LICENSE）；runorca 的 memory store 是 Private Preview（B） | 「外部中枢 + 注入各 agent 原生约定」的思路 | 别把 Orca 当现成方案；朋友体验到的可能是某个 bot 的整理效果，或另一个同名产品 |
| **OpenViking** | 字节火山引擎的**上下文数据库**：`viking://` 文件系统统一 resources/memories/skills；8 类记忆；目录 L0/L1/L2 渐进加载；session commit 异步抽取；MCP tools；AGPL（B） | 渐进加载、8 类记忆、commit 时抽取、`memory_diff` | 部署重（server+VLM+embedding）、无审核队列、向量检索为主；官方 FAQ 明确**不做递归目录检索**。整体引入会绑架我们 |
| **dsh Dream 系** | DSH 生态的「睡眠式巩固」：日账→Dream→长期事实 / 经验；冲突冻结、人工审阅、可回放 typed session log（B/C） | 空闲整合、冲突冻结、每条事实引用原文 | 实测代价很硬：cc-dream 30 题里 Dream 提了 1,137 条改动，deferred 1,001 条（88%）；无插件 27%、有记忆 87%、记忆+Dream 83%——**Dream 不一定提分，主要增加审阅负担** |
| **EGM（Elephant-Goldfish Model）** | Google 组织下的开源**设计评审插件**（Apache-2.0，README 注明不是 Google 官方支持产品）：Elephant 保留项目上下文并起草 spec；Goldfish 是零对话历史的全新子 agent，只读文档 + 引用源码挑刺；人做取舍。24,246 stars（2026-12-01），2026-09-13 建仓，v0.1.1（2026-11-06）；8 个 skill（brainstorm/draft/resolve/review/review-loop/bootstrap/lite/drift-report）（A） | **金鱼审阅**：用全新上下文审设计文档 / 候选记忆，暴露「作者自嗨时漏掉的假设」；drift-report 比对文档与代码 | 它不是记忆存储 / 记忆模型；Elephant 是 L1 项目文档 + 上下文，不是 L2 个人记忆。别把它当 memory-store 的替代 |
| **MemLLM（论文 "From Goldfish to Elephant"）** | Cambridge Engage **working paper**（2026-02-01，未同行评审，DOI 10.33774/coe-2026-xpkvb）：episodic + semantic 两层；utility gating 决定是否存；超容量时分层压缩；consistency-aware retrieval 联合语义相似度 / 时间 / 矛盾规避（B） | 用「gating + 压缩 + 矛盾规避」描述记忆生命周期；和我们的 candidate / tombstone / supersede 同构 | 摘要没有给出可复跑的 benchmark 数字；未同行评审。只借词汇，不作为依据 |

**主流框架**（Mem0 / Letta / Zep / Cognee / MemU / Supermemory）已在会话中扫过，这里只记结论：Mem0 v3 改 ADD-only，记忆持续增长（issue #4956 stale facts）；Letta 的 core/archival/recall + git-backed MemFS 值得借鉴 diff；Zep/Graphiti 的双时态「失效不删除」与我们的 supersede + tombstone 同向；vendor benchmark 不可横向比较。

### 6.3 朋友体感 → 机制诊断

| 体感 | 根因 | 我们的机制 |
|---|---|---|
| ChatGPT 记无关细节、权重太高、刻板印象 | 写入无门槛 + 注入无弃权 + 重要度=显著性；研究显示 2,050 条记忆中 96% 由系统单方创建、52% 含心理推断；OpenAI 自评 0.1%–1% 回答差异构成有害刻板印象（B） | candidate + 相关性阈值 + 衰减 / 反馈；敏感属性不写入 |
| Dream 把一次性信息提成共识 | 抽取即转正；dsh Dream 的 88% deferred 就是审阅成本（B/C） | candidate 默认 + `inferred` `preference`/`procedure` 人工确认 + tombstone |
| CC 模型自写记忆偏差 | 模型有写权、无权威；Claude Code auto memory 冲突时静默选一个（#107519）；旧记忆覆盖新 skill（#112590）；MEMORY.md 被整文件重写丢索引（#112411）（B） | authority 分层：agent 写入默认 agent；`user_stated` 直接陈述可自动 active；`inferred` 偏好/流程用户确认；禁止整文件重写 |
| 想让它摸清「什么时候只要方案、什么时候直接实施」 | 这是**行为契约**，不是事实；模型推断容易跑偏 | `pinned` + `preference`，用户手写 / 确认、短、常驻注入 |
| 多工具记忆大一统 | 各工具存储 / 格式割裂；Cursor 2.1.17 已移除 Memories，Windsurf 迁移 | 项目层 AGENTS.md（git）+ 个人层 gateway DB + MCP 共享；单写者 |
| 教学多端统一进度 | 学习状态不是通用记忆 | mastery 独立 schema（K0–K4 + 证据），memory 只存事件 / 偏好 |

### 6.4 行业证据（口径与样本）

- **Agent Memory Atlas**（B）：911 个系统代码级审查；88 个有 rejected-value tombstone，596 个有负向测试，401 个把 scope 当读路径过滤，233 个有离散 trust state。原话：**"Retrieval is only half the memory problem... correction, not retrieval, is where memory fails."** 口径：机会样本，不是流行率；未复跑。
- **Always-On Agents**（B，arXiv 2606.30306，435 篇编码）：研究集中在 accumulate/retrieve；audit / forget / rollback 明显不足；六轴 authority / scope / mutability / provenance / recoverability / actionability。
- **GEM**（B，arXiv 2605.26252）：长期记忆正确性是 **state trajectory** 的属性；四算子 ingestion / revision / forgetting / retrieval；四失败模式：无节制增长、缺语义修订、容量驱动遗忘、只读检索。
- **Benchmark 冷水**（B/C）：LoCoMo 上 full-context 72.9 > Mem0 66.9；只有 115K 级 LongMemEval，记忆层才反超（71.2 vs 60.2）。**小规模个人记忆的收益主要是跨会话连续性和成本，不是准确率**；context rot 表明注入越多不一定越好。厂商自报分数不可横向比较；检索排名 ≠ 答案正确。
- **ChatGPT 记忆审计**（B，arXiv 2602.01450）：2,050 条记忆中 96% 系统单方创建、28% 含 GDPR 数据、52% 含心理推断；OpenAI 自评 0.1%–1% 回答差异构成有害刻板印象。
- **md+grep 不是落后**（B，DCI arXiv 2605.05242；C，linux.do 讨论）：强 agent 直接 grep 原始语料可胜过稀疏 / 稠密 / 重排基线；个人记忆规模下 FTS5 + Markdown 导出足够，向量不是 v1 必需。

### 6.5 对 M2 的决定（2026-12-01 拍板）

1. **分层**：L0 工作记忆 / compaction（dsh + billion-context 试点）→ L1 项目共识（AGENTS.md / docs）→ L2 个人记忆（gateway SQLite）→ L3 学习状态（mastery）。共享经 gateway RPC，后续 MCP。
2. **schema v3 现在加**：`scope_type/scope_id`、`authority`、`pinned`、`memory_rejections`、`memory_audit`。
3. **转正分层**：`user_stated` + normal + 非 supersede 直接 active；`inferred` `preference` / `procedure` 只能用户确认；`inferred` `fact` / `event` 保留 ≥2 独立会话 / 14 天自动转正；sensitive / supersede / imported 留 candidate。
4. **注入节制**：相关性阈值 0.35（初始假设），低于阈值或无命中注入空；pinned 契约单独 100 token。
5. **顺序**：M2 先 gateway RPC / CLI，M2.x 加 stdio MCP；项目层继续 AGENTS.md。
6. **事件日志口径**：DOMAIN #2 修订为「会话事件是真相；记忆状态以 DB + append-only audit 为准」，不要求从事件日志完全重建。
7. **审核分层**：A/B 自动；C 周报批量 + 低价值 30 天归档；D 对话内确认 + 周报异常；不让用户逐条确认。

### 6.6 不采用 / 待验证

- **不整体引入** OpenViking / LongMemory / Mem0 / Zep：记忆层是主讲点（P5），不能外包给黑盒；只借设计。
- **不在 v1 上向量 / 图谱 / 语义 tombstone**：归一化只能挡「换 id 复活」，挡不住同义改写；等真实语料证明需要再上。
- **EGM 只借「金鱼审阅」**：用于设计文档和 candidate 批量审阅，不把它当记忆存储。
- **待验证**：tombstone 归一化的漏网率；0.35 阈值；20 条 pinned 上限；周报只列异常是否可持续；`user_stated` 直接 active 的误记率；30 天 / importance 3 的归档阈值。

### 6.7 来源

- linux.do：多 Agent 共享记忆 <https://linux.do/t/topic/3245186>
- AWS：AgentCore + OpenViking <https://aws.amazon.com/cn/blogs/china/how-to-leveraging-agentcore-openviking-quick-build-efficient-agent/>
- Agent Memory Atlas <https://neoneye.github.io/agent-memory-atlas/>；Build <https://neoneye.github.io/agent-memory-atlas/build/>；Rejected-value tombstone <https://neoneye.github.io/agent-memory-atlas/patterns/rejected-value-tombstone/>；Tensions <https://neoneye.github.io/agent-memory-atlas/tensions/>
- billion-context <https://github.com/ranxianglei/billion-context>
- LongMemory <https://github.com/CaviraOSS/LongMemory>
- Magpie <https://github.com/yetone/magpie>；记忆子系统 <https://github.com/yetone/magpie/blob/main/docs/subsystems/memory.md>；issue #7517 <https://github.com/yetone/magpie/issues/7517>
- Orca #24959 <https://github.com/stablyai/orca/issues/24959>；brightskye/orca <https://github.com/brightskye/orca>
- OpenViking <https://github.com/volcengine/OpenViking>；Session 文档 <https://github.com/volcengine/OpenViking/blob/main/docs/en/concepts/08-session.md>
- dsh-agent-memory 讨论 <https://github.com/deepseek-ai/deepseek-harness/discussions/2061>；dsh-memory-dreaming <https://github.com/Kerberos255/dsh-memory-dreaming>
- EGM <https://github.com/google/elephant-goldfish-model>；文档索引 <https://github.com/google/elephant-goldfish-model/blob/main/docs/index.md>；原始文章 <https://medium.com/@drensin/elephants-goldfish-and-the-new-golden-age-of-software-engineering-c33641a48874>
- MemLLM working paper <https://www.cambridge.org/engage/coe/article-details/6976210b5cdf9e3db45ef2b2>；DOI <https://doi.org/10.33774/coe-2026-xpkvb>
- GEM <https://arxiv.org/abs/2605.26252>；Always-On Agents <https://arxiv.org/abs/2606.30306>；DCI <https://arxiv.org/abs/2605.05242>；ChatGPT 记忆审计 <https://arxiv.org/abs/2602.01450>
- Claude Code 记忆文档 <https://code.claude.com/docs/en/memory>；ChatGPT Memory <https://help.openai.com/en/articles/8590148-memory-in-chatgpt>
