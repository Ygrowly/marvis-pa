import { rpcErrorKind } from '@marvis/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type CancelResult,
  cancelTurn,
  errorMessage,
  getHistory,
  isUnauthorized,
  listSessions,
  RpcError,
  type SessionSummary,
  sendChat,
} from '../api';
import {
  type ChatView,
  emptyChatView,
  viewFromHistory,
  withCancelling,
  withError,
  withTurnStarted,
  withUserMessage,
} from '../chat-state';
import { readSessionHash, writeSessionHash } from '../session-hash';
import { useSessionEvents } from './useSessionEvents';

export interface ChatSessionOptions {
  /** Auth is resolved and non-null; switching to false resets the chat state. */
  readonly enabled: boolean;
  readonly onUnauthorized: (message?: string) => void;
}

export interface ChatSessionController {
  readonly sessions: readonly SessionSummary[];
  readonly selectedId: string | null;
  readonly view: ChatView;
  readonly sessionLoading: boolean;
  readonly sending: boolean;
  readonly input: string;
  readonly setInput: (value: string) => void;
  readonly selectSession: (sessionId: string) => Promise<void>;
  readonly newChat: () => void;
  readonly submit: () => Promise<void>;
  readonly cancel: () => Promise<void>;
}

export function useChatSession(options: ChatSessionOptions): ChatSessionController {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<ChatView>(emptyChatView);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState('');

  const sessionRef = useRef<string | null>(null);
  const restoredRef = useRef(false);

  const { onUnauthorized } = options;

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await listSessions());
    } catch (error) {
      if (isUnauthorized(error)) {
        onUnauthorized('登录已过期，请重新登录');
        return;
      }
      setView((current) => withError(current, `会话列表加载失败：${errorMessage(error)}`));
    }
  }, [onUnauthorized]);

  const { closeEvents, connectEvents, ensureEvents } = useSessionEvents({
    sessionRef,
    setView,
    onSessionsChanged: refreshSessions,
  });

  const reset = useCallback(() => {
    closeEvents();
    sessionRef.current = null;
    restoredRef.current = false;
    setSessions([]);
    setSelectedId(null);
    setSessionLoading(false);
    setSending(false);
    setView(emptyChatView());
    setInput('');
  }, [closeEvents]);

  useEffect(() => {
    if (!options.enabled) {
      reset();
      return;
    }
    void refreshSessions();
  }, [options.enabled, refreshSessions, reset]);

  useEffect(() => {
    sessionRef.current = selectedId;
  }, [selectedId]);

  const selectSession = useCallback(
    async (sessionId: string) => {
      if (sessionRef.current === sessionId) {
        return;
      }
      closeEvents();
      sessionRef.current = sessionId;
      setSelectedId(sessionId);
      writeSessionHash(sessionId);
      setView(emptyChatView());
      setSessionLoading(true);
      try {
        const history = await getHistory(sessionId, 50);
        if (sessionRef.current !== sessionId) {
          return;
        }
        setView(viewFromHistory(history));
        await connectEvents(sessionId, true);
      } catch (error) {
        if (isUnauthorized(error)) {
          reset();
          onUnauthorized('登录已过期，请重新登录');
          return;
        }
        if (sessionRef.current !== sessionId) {
          return;
        }
        if (error instanceof RpcError && rpcErrorKind(error.code) === 'session_not_found') {
          sessionRef.current = null;
          setSelectedId(null);
          writeSessionHash(null);
        }
        setView((current) => withError(current, `会话加载失败：${errorMessage(error)}`));
      } finally {
        if (sessionRef.current === sessionId) {
          setSessionLoading(false);
        }
      }
    },
    [closeEvents, connectEvents, onUnauthorized, reset],
  );

  useEffect(() => {
    if (!options.enabled || restoredRef.current) {
      return;
    }
    restoredRef.current = true;
    const sessionId = readSessionHash(window.location.hash);
    if (sessionId !== null) {
      void selectSession(sessionId);
    }
  }, [options.enabled, selectSession]);

  const newChat = useCallback(() => {
    closeEvents();
    sessionRef.current = null;
    setSelectedId(null);
    writeSessionHash(null);
    setSessionLoading(false);
    setView(emptyChatView());
    setInput('');
  }, [closeEvents]);

  const submit = useCallback(async () => {
    const text = input.trim();
    if (text.length === 0 || sending || sessionLoading || view.phase !== 'idle') {
      return;
    }

    setSending(true);
    setView((current) => withError(current, null));
    const clientMsgId = crypto.randomUUID();
    const localId = `local-${clientMsgId}`;
    let targetSessionId: string | null = sessionRef.current;

    try {
      if (sessionRef.current === null) {
        const sent = await sendChat(text, undefined, clientMsgId);
        targetSessionId = sent.session_id;
        if (sessionRef.current !== null) {
          // The user opened another session while the request was in flight.
          void refreshSessions();
          return;
        }
        sessionRef.current = sent.session_id;
        setSelectedId(sent.session_id);
        writeSessionHash(sent.session_id);
        setView((current) =>
          withTurnStarted(withUserMessage(current, text, localId), sent.turn_id),
        );
        setInput('');
        await connectEvents(sent.session_id, true);
        void refreshSessions();
        return;
      }

      const sessionId = sessionRef.current;
      if (!(await ensureEvents(sessionId))) {
        return;
      }
      const sent = await sendChat(text, sessionId, clientMsgId);
      if (sessionRef.current !== sessionId) {
        void refreshSessions();
        return;
      }
      setView((current) => withTurnStarted(withUserMessage(current, text, localId), sent.turn_id));
      setInput('');
      if (sent.replayed === true) {
        await connectEvents(sent.session_id, true);
      }
      void refreshSessions();
    } catch (error) {
      if (isUnauthorized(error)) {
        reset();
        onUnauthorized('登录已过期，请重新登录');
        return;
      }
      if (sessionRef.current !== targetSessionId) {
        return;
      }
      setView((current) => withError(current, describeSendError(error)));
    } finally {
      setSending(false);
    }
  }, [
    connectEvents,
    ensureEvents,
    input,
    refreshSessions,
    onUnauthorized,
    reset,
    sending,
    sessionLoading,
    view.phase,
  ]);

  const cancel = useCallback(async () => {
    const turnId = view.activeTurnId;
    if (turnId === null || view.phase === 'cancelling') {
      return;
    }

    setView(withCancelling);
    try {
      const result: CancelResult = await cancelTurn(turnId);
      if (!result.cancelled && result.reason === 'finished') {
        setView((current) => ({
          ...current,
          activeTurnId: null,
          phase: 'idle',
          notice: '这一轮已经结束',
        }));
      }
    } catch (error) {
      if (error instanceof RpcError && rpcErrorKind(error.code) === 'session_not_found') {
        setView((current) => ({
          ...current,
          activeTurnId: null,
          phase: 'idle',
          notice: '这一轮已经结束',
        }));
        return;
      }
      setView((current) => ({
        ...current,
        phase: current.activeTurnId === null ? 'idle' : 'running',
        error: `取消失败：${errorMessage(error)}`,
      }));
    }
  }, [view.activeTurnId, view.phase]);

  return {
    sessions,
    selectedId,
    view,
    sessionLoading,
    sending,
    input,
    setInput,
    selectSession,
    newChat,
    submit,
    cancel,
  };
}

function describeSendError(error: unknown): string {
  if (error instanceof RpcError) {
    switch (rpcErrorKind(error.code)) {
      case 'session_busy':
        return '这个会话还有一轮在跑，等它结束再发。';
      case 'session_not_found':
        return '会话不存在，请新建对话。';
      case 'client_msg_id_in_use':
        return '消息 id 冲突，请重新发送。';
      case 'invalid_params':
        return `请求参数无效：${error.message}`;
      default:
        return `gateway 错误（${error.code}）：${error.message}`;
    }
  }
  return `发送失败：${errorMessage(error)}`;
}
