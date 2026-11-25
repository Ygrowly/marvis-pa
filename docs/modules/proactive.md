# proactive-scheduler / timing（主动调度与时机）

> 模块文档。索引 / 术语 / 跨模块不变量见 [`../DOMAIN.md`](../DOMAIN.md)；架构见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)；里程碑见 [`../PLAN.md`](../PLAN.md)。
> 状态：v0.1（2026-11-24，已对齐）。改动纪律：schema / 状态机级改动在本文留痕。
> 通道决策：v1 只做 CLI + Web；飞书 / 微信 / 自有移动端延后。本文替代早前「飞书优先」的假设；`ARCHITECTURE.md` / `PLAN.md` / `README.md` 已回改（2026-11-25）。

## 1. 边界

**拥有**：
- 触发注册表（早计划 / 晚三对照 / 周检 / issue 跟进 / 掌握度到期）；
- 时间窗、免打扰、频率上限、合并、去重、过期；
- 常驻授权与 L3 例外；
- 投递队列、`push_log`、时机 badcase、pause / mute。

**不拥有**：
- 消息内容（`coach-dispatch` / `coach-review` / `mastery` / `coach-diagnose` 提供 payload）；
- 通道实现（CLI / Web adapter；后续 IM / 移动端 adapter）；
- 目标 / 证据 / 记忆；
- 「发什么」的判断（内容模块给 `priority` + `sensitivity` + `dedupe_key`）。

**接口**：
- `schedule(trigger, run_at, payload_ref, category, priority, sensitivity)`；
- `cancel(trigger_id)` / `enqueue(message)` / `due(now)`；
- `mark_delivered` / `mark_read` / `mark_answered`；
- `pause(scope, until)` / `resume(scope)`；
- `authorize(channel, category, window, days)` / `revoke`；
- `log(range)` / `badcase_add` / `stats(range)` / `channel_capabilities()`。

## 2. 通道 v1：CLI + Web

| channel | v1 能力 | 投递语义 | 限制 |
|---|---|---|---|
| `cli` | 队列 + 下次打开 CLI/TUI 时显示；可选 OS 通知 v1.x | 拉取式 | 终端关闭时收不到 |
| `web` | 应用内 inbox + SSE；打开时可用浏览器通知；PWA Web Push v1.x | 拉取式 + 打开时通知 | 浏览器关闭时收不到 |
| `feishu` / `wechat` / `mobile` | 延后 | 未来 adapter | 未定 |

- **诚实说明**：v1 不是「关掉也能收到」的推送，是「到点排队，打开即见」。真正的后台推送要等 PWA Web Push、IM 或移动端。
- 调度器只 `enqueue`；由 channel adapter 负责投递、已读、回答回写。
- `push_log.status` 区分 `queued` / `delivered` / `read` / `answered`，不把「排队」伪装成「已送达」。
- channel adapter 接口：`enqueue(message)` / `deliver(now)` / `mark_read(id)` / `mark_answered(id, response)` / `capabilities()`。
- 通道决策不写死：飞书、微信、自有移动端都只是 adapter；等教练循环跑通后再选，不在 v1 做原生移动端。

## 3. 触发注册表

| trigger | 时间 | category | 内容方 | priority | v1 |
|---|---|---|---|---|---|
| `morning_plan` | 每天 08:30；08:00 prepare | routine | `coach-dispatch` | normal | 是 |
| `evening_review` | 每天 21:30 | routine | `coach-dispatch` | normal | 是 |
| `weekly_review` | 周六 09:00；08:30 prepare | weekly | `coach-review` | high | 是 |
| `issue_followup` | `follow_up_at` 当天 20:00 | exception | `coach-diagnose` | high | 是 |
| `mastery_due` | 到期日 20:00 | exception | `mastery` | normal | 是 |
| `memory_candidate` | 周日 20:00 | weekly | `memory-extract` | low | v1.x |
| `waiting_list` | 周三 20:00 | weekly | `coach-goals` / dispatch | low | v1.x |

- 触发器只调用内容方的 `prepare` / `due`，生成 payload 后入队；调度器不写内容。
- `dedupe_key` = `trigger:date` 或 `trigger:object_id:date`；同一 key 不重复排队。
- 周检的 08:30 prepare、09:00 send 与 `coach-review` 文档一致。

## 4. 时间策略

- **窗口**：早 08:30–09:00；晚 21:30–22:00；周检周六 09:00–10:00；issue / mastery 20:00–21:00。
- **免打扰**：23:00–07:30 不主动投递；用户主动打开 CLI/Web 时 inbox 仍可看。
- **频率**：每天最多 2 条 routine + 1 条例外；周检单独计算；每条只提醒 1 次。
- **合并**：30 分钟内多个触发合并成一条；例外超过 1 条时优先合并成 digest，合并不了的排到次日。
- **优先级**：`high`（周检 / issue 跟进）> `normal`（早 / 晚）> `low`（记忆候选 / 等待清单）；高优先级可以挤掉低优先级，routine 不被 low 挤掉。
- **去重**：`dedupe_key` 唯一；同一内容 24h 内不重复排队。
- **过期**：早计划 4h、晚三对照 3h、周检 24h、issue 跟进 24h；过期未投递 → `skipped(stale)`，不补发旧消息。
- **无新内容**：内容方返回空 → `skipped(no_content)`，不为了「按时」发一条空提醒。
- **失败**：adapter 投递失败重试 1 次；仍失败标 `failed`，不无限重试。

## 5. 授权与敏感内容

- **常驻授权**：routine 类别在默认窗口内，对用户自己的 CLI/Web 自动排队；不逐条确认。
- **L3 先问**：新通道、敏感内容、发给别人、超出授权类别/窗口。
- **敏感内容**：健康 / 情绪、金钱、关系 / 冲突、求职被拒等；内容方标 `sensitivity='sensitive'`，`push_log.confirmed_at` 为空则不投递。
- 用户是唯一用户；「发给别人」v1 不出现，未来出现时一律 L3。
- 用户可以随时改窗口、撤销授权、暂停；不靠「默认同意」硬推。

## 6. Pause / mute / badcase

- `pause(scope, until)`：`all` / `category`；例：「今天别推」→ 到明天 07:30；「这周别推」→ 到下周一；「只保留周检」→ mute 日常类别。
- pause 期间不投递；恢复后只投递未过期的高优先级消息，过期 routine 标 `skipped(stale)`。
- 全局 pause 由应用层批量更新所有 active 授权；新建授权继承当前 pause。
- 时机 badcase 类型：`too_early` / `too_late` / `too_frequent` / `irrelevant` / `good`；写进 `push_log`，周检修时机。
- v1 只记录 badcase，不自动改窗口；v1.x 再做自动调整。
- 用户可以直接在 CLI/Web 改窗口，不必等周检。

## 7. 数据模型（2 张表）

```sql
push_authorizations (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,                  -- cli/web（v1）；feishu/wechat/mobile 预留
  category TEXT NOT NULL,                 -- morning_plan/evening_review/weekly_review/issue_followup/mastery_due
  window_start TEXT,                      -- HH:MM；空 = 不限
  window_end TEXT,
  days_of_week TEXT,                      -- JSON 数组 1–7；空 = 每天
  status TEXT NOT NULL DEFAULT 'active',  -- active/paused/revoked
  paused_until TEXT,
  granted_at TEXT NOT NULL,
  expires_at TEXT,
  note TEXT,
  UNIQUE(channel, category)
)

push_log (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  trigger_id TEXT,
  content_ref TEXT,                       -- plan/review/issue/breakpoint id
  summary TEXT,                           -- 一行摘要；不复制全文
  dedupe_key TEXT NOT NULL UNIQUE,
  batch_id TEXT,
  channel TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',-- high/normal/low
  sensitivity TEXT NOT NULL DEFAULT 'normal', -- normal/sensitive
  confirmed_at TEXT,                      -- 敏感内容 L3 确认时间
  scheduled_at TEXT NOT NULL,
  queued_at TEXT,
  delivered_at TEXT,
  read_at TEXT,
  answered_at TEXT,
  stale_after TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued/delivered/read/answered/skipped/failed
  skip_reason TEXT,                       -- stale/paused/deduped/no_content/channel_unavailable
  feedback_type TEXT,                     -- too_early/too_late/too_frequent/irrelevant/good
  feedback_note TEXT,
  created_at TEXT NOT NULL
)
```

约束：
- `channel` / `category` / `priority` / `sensitivity` / `status` / `feedback_type` 枚举。
- `dedupe_key` 唯一；同一 key 不重复排队。
- `status` 迁移：queued → delivered → read → answered；queued → skipped/failed；answered 视为已读（`read_at = answered_at`）。
- `sensitivity='sensitive'` 且 `confirmed_at IS NULL` → 不投递。
- `stale_after` 必填；当前时间超过且仍 `queued` → 标 `skipped(stale)`。
- `push_log` 不存全文；`content_ref` + `summary` 足够回溯。
- `push_log` 状态可原地更新；`content_ref` / `dedupe_key` 不可改；badcase 反馈可后补。
- 频率 / 窗口 / 免打扰是应用层校验；表只存授权和日志。
- `push_authorizations` 的 `days_of_week` 用 JSON 数组；`window_start/end` 为同一天内的 HH:MM。
- 全局 pause 批量更新 active 行的 `paused_until`；新建授权继承当前 pause。

## 8. 与其它模块的边界

| 模块 | 关系 |
|---|---|
| `coach-dispatch` | 提供早计划 / 晚三对照 payload；scheduler 触发；不写 plan |
| `coach-review` | 提供周检 payload；08:30 prepare、09:00 入队；不写 review |
| `mastery` | 提供 `due()` 列表；scheduler 触发；不写 evidence |
| `coach-diagnose` | 提供 issue 跟进 payload；scheduler 触发；不写 issue |
| `gateway / cli / web` | 执行投递 / 已读 / 回答；scheduler 只入队 |
| `gateway` | 承载 Web / SSE / API；scheduler 通过它投递 |
| `eval-harness` | 读 `push_log` / badcase；不写 |
| `memory-extract` / `memory-store` | 未来记忆候选提醒；v1.x |
| `coach-goals` | 未来等待清单提醒；v1.x |

## 9. v1 范围与延后

**v1 做**：CLI + Web adapter；5 个触发；窗口 / 免打扰 / 频率 / 合并 / 去重 / 过期；常驻授权；敏感内容 L3；pause / mute；`push_log` / 时机 badcase；2 张表。

**v1.x 延后**：PWA Web Push；CLI daemon OS 通知；飞书 / 微信 / 自有移动端 adapter（未定）；自动调整窗口；记忆候选 / 等待清单触发；日历专注块；月检提醒。

**待验证（假设）**：
- 08:30 / 21:30 是否合适；
- 2 routine + 1 exception 是否够；
- 拉取式 CLI/Web 是否足够支撑「主动」体验；
- 过期窗口（4h / 3h / 24h）是否合理；
- 用户会记录时机 badcase；
- 后续选 IM 还是移动端，取决于使用数据，不在 v1 决定。

## 10. 示例

```
日常：
08:00  dispatch.prepare(date)
08:30  morning_plan 入队 → Web inbox；CLI 下次打开显示
09:10  用户打开 Web，读到计划 → push_log: read
21:30  evening_review 入队（3 条）
22:00  用户回三对照 → push_log: answered
23:00–07:30 免打扰，不主动投递

周六：
08:30  review.prepare
09:00  weekly_review 入队
20:00  未读 → 1 次提醒（仍属 weekly_review）
周日 09:00 推送过期 → push_log: skipped(stale)；review 仍在 Web inbox / due，不静默消失
```

## 11. 变更记录

- 2026-11-24：proactive 对齐。决定：v1 通道 CLI + Web；5 个触发；早 08:30 / 晚 21:30 / 周检周六 09:00；免打扰 23:00–07:30；2 routine + 1 exception；常驻授权 + 敏感内容 L3；push_log + 时机 badcase；2 张表。通道决策替代早前「飞书优先」，ARCHITECTURE / PLAN / README 已回改（2026-11-25）。
