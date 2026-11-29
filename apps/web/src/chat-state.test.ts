import { describe, expect, it } from 'vitest';
import {
  emptyChatView,
  viewFromHistory,
  withActiveTurn,
  withAssistantMessage,
  withCancelling,
  withTurnEnd,
  withTurnStarted,
  withUserMessage,
} from './chat-state';

const history = {
  session_id: 's1',
  messages: [
    { role: 'user' as const, text: 'hello', seq: 2 },
    { role: 'assistant' as const, text: 'hi', seq: 3 },
  ],
  last_seq: 4,
};

describe('chat state', () => {
  it('maps history and tracks the covered sequence', () => {
    const view = viewFromHistory(history);

    expect(view.messages).toEqual([
      { id: 'h-2-0', role: 'user', text: 'hello', seq: 2 },
      { id: 'h-3-1', role: 'assistant', text: 'hi', seq: 3 },
    ]);
    expect(view.historySeq).toBe(4);
  });

  it('skips replayed assistant messages already covered by history', () => {
    const view = viewFromHistory(history);

    expect(withAssistantMessage(view, 'duplicate', 3).messages).toHaveLength(2);
    expect(withAssistantMessage(view, 'duplicate', 4).messages).toHaveLength(2);

    const next = withAssistantMessage(view, 'new', 5);
    expect(next.messages).toHaveLength(3);
    expect(next.messages[2]).toMatchObject({ role: 'assistant', text: 'new', seq: 5 });
    expect(next.historySeq).toBe(5);
  });

  it('keeps a local message until history catches up, without duplicating it', () => {
    const pending = withUserMessage(emptyChatView(), 'new question', 'local-1');
    const recovered = viewFromHistory(history, pending);

    expect(recovered.messages.at(-1)).toMatchObject({
      id: 'local-1',
      role: 'user',
      text: 'new question',
    });

    const caughtUp = viewFromHistory(
      {
        ...history,
        messages: [...history.messages, { role: 'user', text: 'new question', seq: 5 }],
        last_seq: 6,
      },
      recovered,
    );
    expect(caughtUp.messages.filter((message) => message.text === 'new question')).toHaveLength(1);
    expect(caughtUp.historySeq).toBe(6);
  });

  it('keeps live messages that arrived while history was being fetched', () => {
    const before = viewFromHistory(history);
    const live = withAssistantMessage(before, 'late reply', 6);

    const merged = viewFromHistory(history, live);

    expect(merged.messages.map((message) => message.text)).toEqual(['hello', 'hi', 'late reply']);
    expect(merged.historySeq).toBe(6);
  });

  it('does not drop a pending message just because an older one has the same text', () => {
    const older = viewFromHistory({
      session_id: 's1',
      messages: [{ role: 'user', text: 'same', seq: 2 }],
      last_seq: 2,
    });
    const pending = withUserMessage(older, 'same', 'local-1');

    const merged = viewFromHistory(
      {
        session_id: 's1',
        messages: [{ role: 'user', text: 'same', seq: 2 }],
        last_seq: 2,
      },
      pending,
    );
    expect(merged.messages.filter((message) => message.text === 'same')).toHaveLength(2);

    const caughtUp = viewFromHistory(
      {
        session_id: 's1',
        messages: [
          { role: 'user', text: 'same', seq: 2 },
          { role: 'user', text: 'same', seq: 3 },
        ],
        last_seq: 3,
      },
      merged,
    );
    expect(caughtUp.messages.filter((message) => message.text === 'same')).toHaveLength(2);
  });

  it('tracks turn lifecycle and ignores events from other turns', () => {
    const running = withTurnStarted(emptyChatView(), 'turn-1');
    expect(running.phase).toBe('running');
    expect(running.activeTurnId).toBe('turn-1');

    expect(withTurnEnd(running, 'other', 'ok').phase).toBe('running');

    const cancelled = withTurnEnd(running, 'turn-1', 'cancelled');
    expect(cancelled.phase).toBe('idle');
    expect(cancelled.activeTurnId).toBeNull();
    expect(cancelled.notice).toContain('取消');
  });

  it('marks cancellation and reports budget stops', () => {
    const running = withTurnStarted(emptyChatView(), 'turn-1');
    expect(withCancelling(running).phase).toBe('cancelling');

    const budget = withTurnEnd(running, 'turn-1', 'budget');
    expect(budget.notice).toContain('预算');
  });

  it('adopts the active turn from a ready frame, including a stale-turn clear', () => {
    const running = withActiveTurn(emptyChatView(), 'turn-1');
    expect(running.phase).toBe('running');
    expect(running.activeTurnId).toBe('turn-1');

    expect(withActiveTurn(running, 'turn-1')).toBe(running);
    expect(withActiveTurn(running, 'turn-2').activeTurnId).toBe('turn-2');

    const cleared = withActiveTurn(running, null);
    expect(cleared.phase).toBe('idle');
    expect(cleared.activeTurnId).toBeNull();
  });

  it('shows a failed turn as an error, not a notice', () => {
    const running = withTurnStarted(emptyChatView(), 'turn-1');
    const failed = withTurnEnd(running, 'turn-1', 'error', 'provider down');

    expect(failed.phase).toBe('idle');
    expect(failed.error).toBe('provider down');
    expect(failed.notice).toBeNull();
  });
});
