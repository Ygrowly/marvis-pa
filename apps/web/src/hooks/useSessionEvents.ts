import { dshSequence } from '@marvis/shared';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
} from 'react';
import { errorMessage, eventsUrl, getHistory } from '../api';
import {
  type ChatView,
  viewFromHistory,
  withActiveTurn,
  withAssistantMessage,
  withError,
  withNotice,
  withTurnEnd,
  withTurnStarted,
} from '../chat-state';
import { readEventData, readEventNumber, readEventString, readTurnStatus } from '../events';

export interface SessionEventsOptions {
  readonly sessionRef: RefObject<string | null>;
  readonly setView: Dispatch<SetStateAction<ChatView>>;
  readonly onSessionsChanged: () => void;
}

export interface SessionEventsController {
  readonly closeEvents: () => void;
  readonly connectEvents: (sessionId: string, replayAll: boolean) => Promise<EventSource>;
  readonly ensureEvents: (sessionId: string) => Promise<boolean>;
}

/** Owns the per-session EventSource, its ready handshake, and SSE handlers. */
export function useSessionEvents(options: SessionEventsOptions): SessionEventsController {
  const eventsRef = useRef<EventSource | null>(null);
  const readyRef = useRef<Promise<void> | null>(null);
  const cancelConnectRef = useRef<(() => void) | null>(null);
  const resyncingRef = useRef(false);
  const { sessionRef, setView, onSessionsChanged } = options;

  const closeEvents = useCallback(() => {
    cancelConnectRef.current?.();
    cancelConnectRef.current = null;
    eventsRef.current?.close();
    eventsRef.current = null;
    readyRef.current = null;
  }, []);

  useEffect(() => closeEvents, [closeEvents]);

  const connectEvents = useCallback(
    (sessionId: string, replayAll: boolean): Promise<EventSource> => {
      closeEvents();
      const source = new EventSource(eventsUrl(sessionId, replayAll));
      eventsRef.current = source;

      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      readyRef.current = ready;

      const timer = setTimeout(() => {
        rejectReady(new Error('事件流连接超时'));
      }, 15_000);

      let cancelled = false;
      const cancel = () => {
        if (cancelled) {
          return;
        }
        cancelled = true;
        clearTimeout(timer);
        source.close();
        resolveReady();
      };
      cancelConnectRef.current = cancel;

      let readyOnce = false;
      source.addEventListener('ready', (event) => {
        clearTimeout(timer);
        if (eventsRef.current !== source) {
          return;
        }
        const data = readEventData(event as MessageEvent);
        const activeTurnId = readEventString(data, 'active_turn_id');
        setView((current) => withActiveTurn(withNotice(current, null), activeTurnId));
        if (!readyOnce) {
          readyOnce = true;
          resolveReady();
        }
      });

      source.onopen = () => {
        if (eventsRef.current !== source) {
          return;
        }
        setView((current) => withNotice(current, null));
      };
      source.onerror = () => {
        if (eventsRef.current !== source) {
          return;
        }
        if (source.readyState === EventSource.CLOSED) {
          clearTimeout(timer);
          rejectReady(new Error('事件流已关闭'));
          setView((current) => withError(current, '事件流已断开；刷新页面可重新连接'));
        } else {
          setView((current) => withNotice(current, '事件流重连中…'));
        }
      };

      const listen = (name: string, handler: (event: MessageEvent) => void) => {
        source.addEventListener(name, (event) => {
          if (eventsRef.current !== source) {
            return;
          }
          handler(event as MessageEvent);
        });
      };

      listen('resync', () => {
        if (resyncingRef.current) {
          return;
        }
        resyncingRef.current = true;
        setView((current) => withNotice(current, '事件缺口，正在补齐历史…'));
        void getHistory(sessionId, 50)
          .then((history) => {
            if (sessionRef.current !== sessionId) {
              return;
            }
            setView((current) => withNotice(viewFromHistory(history, current), null));
          })
          .catch((error: unknown) => {
            if (sessionRef.current !== sessionId) {
              return;
            }
            setView((current) => withError(current, `历史补齐失败：${errorMessage(error)}`));
          })
          .finally(() => {
            resyncingRef.current = false;
          });
      });

      listen('turn.start', (event) => {
        const data = readEventData(event);
        const turnId = readEventString(data, 'turn_id');
        if (turnId === null) {
          return;
        }
        const seq = dshSequence(event.lastEventId, sessionId);
        setView((current) => {
          if (seq !== null && current.historySeq !== null && seq <= current.historySeq) {
            return current;
          }
          return withTurnStarted(current, turnId);
        });
      });

      listen('message.done', (event) => {
        const data = readEventData(event);
        const text = readEventString(data, 'text');
        if (text === null || text.length === 0) {
          return;
        }
        const turnId = readEventString(data, 'turn_id');
        const seq = dshSequence(event.lastEventId, sessionId);
        setView((current) => {
          const started =
            turnId !== null && current.activeTurnId === null
              ? withTurnStarted(current, turnId)
              : current;
          return withAssistantMessage(started, text, seq ?? undefined);
        });
      });

      listen('turn.end', (event) => {
        const data = readEventData(event);
        const turnId = readEventString(data, 'turn_id');
        const status = readTurnStatus(data);
        if (turnId === null || status === null) {
          return;
        }
        const message = readEventString(data, 'message') ?? undefined;
        setView((current) => withTurnEnd(current, turnId, status, message));
        onSessionsChanged();
      });

      listen('budget.warning', (event) => {
        const data = readEventData(event);
        const budget = readEventString(data, 'budget') ?? '预算';
        const used = readEventNumber(data, 'used');
        const limit = readEventNumber(data, 'limit');
        const detail =
          used !== null && limit !== null && limit > 0 ? `${budget} ${used}/${limit}` : budget;
        setView((current) => withNotice(current, `预算提醒：${detail}`));
      });

      listen('budget.exceeded', (event) => {
        const data = readEventData(event);
        const hint =
          readEventString(data, 'hint') ?? readEventString(data, 'message') ?? '本轮预算已用尽';
        setView((current) => withNotice(current, hint));
      });

      listen('error', (event) => {
        const data = readEventData(event);
        const message =
          readEventString(data, 'message') ?? readEventString(data, 'code') ?? '本轮失败';
        setView((current) => withError(current, message));
      });

      listen('tool.call', (event) => {
        const data = readEventData(event);
        const name = readEventString(data, 'name') ?? '工具';
        setView((current) => withNotice(current, `正在调用工具：${name}`));
      });

      listen('tool.result', () => {
        setView((current) => withNotice(current, null));
      });

      listen('session.title', () => {
        onSessionsChanged();
      });

      return ready.then(
        () => source,
        (error: Error) => {
          source.close();
          if (eventsRef.current === source) {
            eventsRef.current = null;
            readyRef.current = null;
          }
          if (cancelConnectRef.current === cancel) {
            cancelConnectRef.current = null;
          }
          throw error;
        },
      );
    },
    [closeEvents, onSessionsChanged, sessionRef, setView],
  );

  const ensureEvents = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (sessionRef.current !== sessionId) {
        return false;
      }
      const source = eventsRef.current;
      if (
        source !== null &&
        source.readyState !== EventSource.CLOSED &&
        readyRef.current !== null
      ) {
        await readyRef.current;
        return sessionRef.current === sessionId;
      }
      await connectEvents(sessionId, true);
      return sessionRef.current === sessionId;
    },
    [connectEvents, sessionRef],
  );

  return { closeEvents, connectEvents, ensureEvents };
}
