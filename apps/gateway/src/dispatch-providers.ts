import type { DispatchPlanDetail, SqliteDispatchRepository } from './dispatch-store.js';
import type {
  ProactiveContentProvider,
  ProactivePayload,
  ProactivePrepareInput,
} from './proactive-scheduler.js';

/**
 * M3-1 content providers. Plan selection stays deterministic inside the store;
 * these providers only turn a plan into one push payload. The AI proposal path
 * (natural-language dump parsing / model classification) lands in M3-1b.
 */
export class MorningPlanProvider implements ProactiveContentProvider {
  constructor(private readonly dispatch: SqliteDispatchRepository) {}

  async prepare(input: ProactivePrepareInput): Promise<readonly ProactivePayload[]> {
    const existing = this.dispatch.getPlanByDate(input.date);
    let detail: DispatchPlanDetail | null = existing;
    if (detail === null) {
      detail = this.dispatch.generatePlan({ date: input.date });
    }
    if (detail === null) {
      return [];
    }
    if (detail.plan.status === 'closed') {
      return [];
    }
    if (detail.plan.status === 'draft') {
      detail = this.dispatch.confirmPlan(detail.plan.id);
    }
    return [planPayload(detail, '今日计划')];
  }
}

export class EveningReviewProvider implements ProactiveContentProvider {
  constructor(private readonly dispatch: SqliteDispatchRepository) {}

  async prepare(input: ProactivePrepareInput): Promise<readonly ProactivePayload[]> {
    // Newest first: the shared routine cap (2/day) must not let an old overdue
    // plan crowd out today's evening review.
    return [...this.dispatch.listOpenPlans(input.date)]
      .sort((left, right) => right.plan.planDate.localeCompare(left.plan.planDate))
      .map((detail) => planPayload(detail, '计划未收口'));
  }
}

const MAX_SUMMARY_CHARS = 500;

function planPayload(detail: DispatchPlanDetail, prefix: string): ProactivePayload {
  const mostImportant = detail.items.find((item) => item.isMostImportant);
  const count = detail.items.length;
  const parts = [`${prefix}：${detail.plan.planDate} ${count} 件`];
  if (mostImportant !== undefined) {
    parts.push(`要事：${mostImportant.description}`);
  }
  return {
    summary: parts.join('；').slice(0, MAX_SUMMARY_CHARS),
    contentRef: detail.plan.id,
    dedupeSuffix: detail.plan.id,
  };
}
