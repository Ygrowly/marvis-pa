import type {
  ProactiveContentProvider,
  ProactivePayload,
  ProactivePrepareInput,
} from './proactive-scheduler.js';
import {
  defaultReviewWeekStart,
  type ReviewRecord,
  type SqliteReviewRepository,
} from './review-store.js';

const MAX_SUMMARY_CHARS = 500;

/**
 * M3-2 weekly review content provider. The M3-0 scheduler calls providers once
 * at the occurrence time, so prepare and send happen in the same call (the
 * documented 08:30 prepare / 09:00 send split is deferred). The push summary
 * carries counts only; mistake and error details stay behind `review.get`.
 */
export class WeeklyReviewProvider implements ProactiveContentProvider {
  constructor(private readonly reviews: SqliteReviewRepository) {}

  async prepare(input: ProactivePrepareInput): Promise<readonly ProactivePayload[]> {
    const weekStart = defaultReviewWeekStart(input.now);
    let review = this.reviews.getByWeek(weekStart);
    if (review === null) {
      review = this.reviews.prepare({ weekStart });
    }
    if (review.status === 'closed' || review.status === 'skipped') {
      return [];
    }
    if (review.sentAt === null) {
      review = this.reviews.send(review.id);
    }
    return [reviewPayload(review)];
  }
}

function reviewPayload(review: ReviewRecord): ProactivePayload {
  const goals = review.goalSnapshot.goals.length;
  const openMistakes = review.stats.mistakes.open;
  const dueChecks = review.thresholdCheck.checks.filter((check) => check.status === 'due').length;
  const summary = `周检：${review.weekStart}–${review.weekEnd}，${goals} 个目标，${openMistakes} 条未消灭错题，${dueChecks} 条策略待判定`;
  return {
    summary: summary.slice(0, MAX_SUMMARY_CHARS),
    contentRef: review.id,
    dedupeSuffix: review.id,
  };
}
