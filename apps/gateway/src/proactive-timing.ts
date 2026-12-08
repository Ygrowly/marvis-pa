/**
 * Pure timing and policy helpers for the proactive scheduler.
 *
 * Everything is evaluated in the process-local timezone: the gateway container
 * receives `TZ` so "08:30" means the user's wall clock. `now` is passed in as
 * epoch milliseconds so tests never depend on the real clock.
 */

export const PROACTIVE_CATEGORIES = [
  'morning_plan',
  'evening_review',
  'weekly_review',
  'issue_followup',
  'mastery_due',
] as const;
export type ProactiveCategory = (typeof PROACTIVE_CATEGORIES)[number];

/** `feishu` / `wechat` / `mobile` are reserved by the schema, not v1 adapters. */
export const PROACTIVE_CHANNELS = ['cli', 'web', 'feishu', 'wechat', 'mobile'] as const;
export type ProactiveChannel = (typeof PROACTIVE_CHANNELS)[number];
export const V1_CHANNELS = ['cli', 'web'] as const;
export type V1Channel = (typeof V1_CHANNELS)[number];

export type ProactivePriority = 'high' | 'normal' | 'low';
export type ProactiveSensitivity = 'normal' | 'sensitive';
export type PushStatus = 'queued' | 'delivered' | 'read' | 'answered' | 'skipped' | 'failed';
export type SkipReason =
  | 'stale'
  | 'paused'
  | 'deduped'
  | 'no_content'
  | 'channel_unavailable'
  | 'frequency';
export type FeedbackType = 'too_early' | 'too_late' | 'too_frequent' | 'irrelevant' | 'good';

export type TriggerKind = 'routine' | 'weekly' | 'exception';

export interface ProactiveTriggerDefinition {
  readonly id: string;
  readonly category: ProactiveCategory;
  readonly kind: TriggerKind;
  /** Local weekday 1=Mon .. 7=Sun; `null` means every day. */
  readonly weekday: number | null;
  readonly hour: number;
  readonly minute: number;
  /** A queued occurrence older than this is not delivered. */
  readonly staleMs: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The five v1 triggers from `docs/modules/proactive.md` §3. Content providers
 * are registered separately; a trigger without a provider is not scheduled.
 */
export const V1_TRIGGERS: readonly ProactiveTriggerDefinition[] = [
  {
    id: 'morning_plan',
    category: 'morning_plan',
    kind: 'routine',
    weekday: null,
    hour: 8,
    minute: 30,
    staleMs: 4 * HOUR_MS,
  },
  {
    id: 'evening_review',
    category: 'evening_review',
    kind: 'routine',
    weekday: null,
    hour: 21,
    minute: 30,
    staleMs: 3 * HOUR_MS,
  },
  {
    id: 'weekly_review',
    category: 'weekly_review',
    kind: 'weekly',
    weekday: 6,
    hour: 9,
    minute: 0,
    staleMs: 24 * HOUR_MS,
  },
  {
    id: 'issue_followup',
    category: 'issue_followup',
    kind: 'exception',
    weekday: null,
    hour: 20,
    minute: 0,
    staleMs: 24 * HOUR_MS,
  },
  {
    id: 'mastery_due',
    category: 'mastery_due',
    kind: 'exception',
    weekday: null,
    hour: 20,
    minute: 0,
    staleMs: 24 * HOUR_MS,
  },
];

/** Local `YYYY-MM-DD`, matching the date convention used elsewhere. */
export function localDateKey(now: number): string {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 1=Mon .. 7=Sun, the `days_of_week` convention in the module doc. */
export function weekdayOf(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

/**
 * The most recent scheduled occurrence at or before `now`, looking back one
 * week. Daily triggers look at today (or yesterday when today's time has not
 * arrived); weekly triggers search up to seven days back.
 */
export function mostRecentOccurrence(
  trigger: ProactiveTriggerDefinition,
  now: number,
): number | null {
  const at = new Date(now);
  for (let back = 0; back <= 7; back += 1) {
    const candidate = new Date(
      at.getFullYear(),
      at.getMonth(),
      at.getDate() - back,
      trigger.hour,
      trigger.minute,
      0,
      0,
    );
    if (trigger.weekday !== null && weekdayOf(candidate) !== trigger.weekday) {
      continue;
    }
    if (candidate.getTime() <= now) {
      return candidate.getTime();
    }
  }
  return null;
}

export function isWithinDays(daysOfWeek: readonly number[] | null, date: Date): boolean {
  if (daysOfWeek === null || daysOfWeek.length === 0) {
    return true;
  }
  return daysOfWeek.includes(weekdayOf(date));
}

/** `HH:MM` windows are same-day; overnight windows wrap (23:00–07:30). */
export function isWithinWindow(start: string | null, end: string | null, date: Date): boolean {
  if (start === null || end === null) {
    return true;
  }
  const startMinutes = parseClock(start);
  const endMinutes = parseClock(end);
  if (startMinutes === null || endMinutes === null) {
    return false;
  }
  const minutes = date.getHours() * 60 + date.getMinutes();
  if (startMinutes <= endMinutes) {
    return minutes >= startMinutes && minutes <= endMinutes;
  }
  return minutes >= startMinutes || minutes <= endMinutes;
}

export function parseClock(value: string): number | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    return null;
  }
  const [hours, minutes] = value.split(':').map(Number);
  if (hours === undefined || minutes === undefined) {
    return null;
  }
  return hours * 60 + minutes;
}

/** Daily caps from the module doc: 2 routine, 1 exception, weekly separate. */
export function dailyLimit(kind: TriggerKind): number | null {
  switch (kind) {
    case 'routine':
      return 2;
    case 'exception':
      return 1;
    case 'weekly':
      return null;
  }
}

export function priorityForKind(kind: TriggerKind): ProactivePriority {
  return kind === 'routine' ? 'normal' : 'high';
}

export function isProactiveCategory(value: unknown): value is ProactiveCategory {
  return typeof value === 'string' && (PROACTIVE_CATEGORIES as readonly string[]).includes(value);
}

export function isV1Channel(value: unknown): value is V1Channel {
  return typeof value === 'string' && (V1_CHANNELS as readonly string[]).includes(value);
}

export function isFeedbackType(value: unknown): value is FeedbackType {
  return (
    value === 'too_early' ||
    value === 'too_late' ||
    value === 'too_frequent' ||
    value === 'irrelevant' ||
    value === 'good'
  );
}
