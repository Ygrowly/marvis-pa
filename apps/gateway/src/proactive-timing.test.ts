import { describe, expect, it } from 'vitest';
import {
  dailyLimit,
  isWithinDays,
  isWithinWindow,
  localDateKey,
  mostRecentOccurrence,
  parseClock,
  priorityForKind,
  V1_TRIGGERS,
  weekdayOf,
} from './proactive-timing.js';

const at = (year: number, month: number, day: number, hour = 0, minute = 0): number =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

function trigger(id: string) {
  const found = V1_TRIGGERS.find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new Error(`missing trigger: ${id}`);
  }
  return found;
}

describe('proactive timing helpers', () => {
  it('keys dates by local calendar day', () => {
    expect(localDateKey(at(2026, 12, 8, 9, 0))).toBe('2026-12-08');
    expect(localDateKey(at(2026, 12, 8, 23, 59))).toBe('2026-12-08');
    expect(localDateKey(at(2027, 1, 1, 0, 0))).toBe('2027-01-01');
  });

  it('numbers weekdays 1=Mon .. 7=Sun', () => {
    expect(weekdayOf(new Date(2026, 11, 7))).toBe(1); // Monday
    expect(weekdayOf(new Date(2026, 11, 8))).toBe(2); // Tuesday
    expect(weekdayOf(new Date(2026, 11, 13))).toBe(7); // Sunday
  });

  it('finds the most recent daily occurrence', () => {
    const morning = trigger('morning_plan');
    expect(mostRecentOccurrence(morning, at(2026, 12, 8, 9, 0))).toBe(at(2026, 12, 8, 8, 30));
    expect(mostRecentOccurrence(morning, at(2026, 12, 8, 8, 30))).toBe(at(2026, 12, 8, 8, 30));
    expect(mostRecentOccurrence(morning, at(2026, 12, 8, 7, 0))).toBe(at(2026, 12, 7, 8, 30));
  });

  it('finds the most recent weekly occurrence', () => {
    const weekly = trigger('weekly_review'); // Saturday 09:00
    // 2026-12-08 is a Tuesday; the most recent Saturday is 2026-12-05.
    expect(mostRecentOccurrence(weekly, at(2026, 12, 8, 10, 0))).toBe(at(2026, 12, 5, 9, 0));
    // On Saturday before 09:00 the previous Saturday is used.
    expect(mostRecentOccurrence(weekly, at(2026, 12, 5, 8, 0))).toBe(at(2026, 11, 28, 9, 0));
  });

  it('filters days_of_week and time windows', () => {
    expect(isWithinDays(null, new Date(2026, 11, 8))).toBe(true);
    expect(isWithinDays([], new Date(2026, 11, 8))).toBe(true);
    expect(isWithinDays([2, 4], new Date(2026, 11, 8))).toBe(true);
    expect(isWithinDays([1, 3], new Date(2026, 11, 8))).toBe(false);

    expect(isWithinWindow(null, null, new Date(2026, 11, 8, 9, 0))).toBe(true);
    expect(isWithinWindow('08:00', '10:00', new Date(2026, 11, 8, 9, 0))).toBe(true);
    expect(isWithinWindow('08:00', '10:00', new Date(2026, 11, 8, 10, 0))).toBe(true);
    expect(isWithinWindow('08:00', '10:00', new Date(2026, 11, 8, 10, 1))).toBe(false);
    // Overnight windows wrap.
    expect(isWithinWindow('23:00', '07:30', new Date(2026, 11, 8, 23, 30))).toBe(true);
    expect(isWithinWindow('23:00', '07:30', new Date(2026, 11, 8, 6, 0))).toBe(true);
    expect(isWithinWindow('23:00', '07:30', new Date(2026, 11, 8, 12, 0))).toBe(false);
    expect(isWithinWindow('bad', '10:00', new Date(2026, 11, 8, 9, 0))).toBe(false);
  });

  it('parses HH:MM clocks', () => {
    expect(parseClock('00:00')).toBe(0);
    expect(parseClock('23:59')).toBe(23 * 60 + 59);
    expect(parseClock('24:00')).toBeNull();
    expect(parseClock('8:30')).toBeNull();
    expect(parseClock('08:60')).toBeNull();
  });

  it('applies the daily caps and priorities from the module doc', () => {
    expect(dailyLimit('routine')).toBe(2);
    expect(dailyLimit('exception')).toBe(1);
    expect(dailyLimit('weekly')).toBeNull();
    expect(priorityForKind('routine')).toBe('normal');
    expect(priorityForKind('weekly')).toBe('high');
    expect(priorityForKind('exception')).toBe('high');
  });

  it('defines the five v1 triggers', () => {
    expect(V1_TRIGGERS.map((candidate) => candidate.id)).toEqual([
      'morning_plan',
      'evening_review',
      'weekly_review',
      'issue_followup',
      'mastery_due',
    ]);
  });
});
