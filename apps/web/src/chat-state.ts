import type { HistoryResult } from './api';

export interface DisplayMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly text: string;
  readonly seq?: number;
}

export type TurnPhase = 'idle' | 'running' | 'cancelling';
export type TurnStatus = 'ok' | 'cancelled' | 'budget' | 'error';

export interface ChatView {
  readonly messages: readonly DisplayMessage[];
  /** Highest dsh sequence already represented by `messages`. */
  readonly historySeq: number | null;
  readonly activeTurnId: string | null;
  readonly phase: TurnPhase;
  readonly error: string | null;
  readonly notice: string | null;
}

export function emptyChatView(): ChatView {
  return {
    messages: [],
    historySeq: null,
    activeTurnId: null,
    phase: 'idle',
    error: null,
    notice: null,
  };
}

export function viewFromHistory(history: HistoryResult, previous?: ChatView): ChatView {
  const previousSeq = previous?.historySeq ?? null;
  const coveredSeq = maxSeq(previousSeq, history.last_seq);
  const messages: DisplayMessage[] = history.messages.map((message, index) => ({
    id: `h-${message.seq ?? 'x'}-${index}`,
    role: message.role,
    text: message.text,
    ...(message.seq === undefined ? {} : { seq: message.seq }),
  }));

  const appearedInHistory = (message: DisplayMessage): boolean =>
    history.messages.some(
      (candidate) =>
        candidate.role === message.role &&
        candidate.text === message.text &&
        (previousSeq === null || candidate.seq === undefined || candidate.seq > previousSeq),
    );

  // A resync can race live frames: keep what history does not cover yet, in the
  // order it was displayed. Local messages have no seq until the JSONL catches up.
  for (const message of previous?.messages ?? []) {
    if (message.id.startsWith('local-')) {
      if (!appearedInHistory(message)) {
        messages.push(message);
      }
      continue;
    }
    if (
      message.seq !== undefined &&
      (history.last_seq === null || message.seq > history.last_seq)
    ) {
      messages.push(message);
    }
  }

  return {
    messages,
    historySeq: coveredSeq,
    activeTurnId: previous?.activeTurnId ?? null,
    phase: previous?.phase ?? 'idle',
    error: previous?.error ?? null,
    notice: previous?.notice ?? null,
  };
}

export function withUserMessage(view: ChatView, text: string, id: string): ChatView {
  return {
    ...view,
    messages: [...view.messages, { id, role: 'user', text }],
    error: null,
  };
}

export function withTurnStarted(view: ChatView, turnId: string): ChatView {
  return {
    ...view,
    activeTurnId: turnId,
    phase: 'running',
    error: null,
    notice: null,
  };
}

/**
 * Adopt the gateway's view of the current turn. A reconnect may learn the
 * turn finished while the stream was down, so `null` must clear stale state.
 */
export function withActiveTurn(view: ChatView, turnId: string | null): ChatView {
  if (turnId === null) {
    return view.activeTurnId === null ? view : { ...view, activeTurnId: null, phase: 'idle' };
  }
  return view.activeTurnId === turnId ? view : withTurnStarted(view, turnId);
}

export function withAssistantMessage(view: ChatView, text: string, seq?: number): ChatView {
  if (seq !== undefined && view.historySeq !== null && seq <= view.historySeq) {
    return view;
  }
  if (seq !== undefined && view.messages.some((message) => message.seq === seq)) {
    return view;
  }

  return {
    ...view,
    messages: [
      ...view.messages,
      {
        id: `a-${seq ?? view.messages.length}-${view.messages.length}`,
        role: 'assistant',
        text,
        ...(seq === undefined ? {} : { seq }),
      },
    ],
    historySeq: maxSeq(view.historySeq, seq ?? null),
  };
}

export function withTurnEnd(
  view: ChatView,
  turnId: string,
  status: TurnStatus,
  message?: string,
): ChatView {
  if (view.activeTurnId === null || view.activeTurnId !== turnId) {
    return view;
  }

  if (status === 'error') {
    return {
      ...view,
      activeTurnId: null,
      phase: 'idle',
      notice: null,
      error: message ?? '本轮失败',
    };
  }

  const notice =
    status === 'cancelled' ? '本轮已取消' : status === 'budget' ? '预算已用尽，本轮已停止' : null;

  return {
    ...view,
    activeTurnId: null,
    phase: 'idle',
    notice,
  };
}

export function withCancelling(view: ChatView): ChatView {
  if (view.activeTurnId === null) {
    return view;
  }
  return { ...view, phase: 'cancelling', error: null };
}

export function withNotice(view: ChatView, notice: string | null): ChatView {
  return { ...view, notice };
}

export function withError(view: ChatView, error: string | null): ChatView {
  return { ...view, error };
}

function maxSeq(a: number | null, b: number | null): number | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return Math.max(a, b);
}
