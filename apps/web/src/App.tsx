import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AuthInfo,
  type CancelResult,
  cancelTurn,
  errorMessage,
  eventsUrl,
  getAuth,
  getHistory,
  isUnauthorized,
  listSessions,
  login,
  logout,
  RpcError,
  type SessionSummary,
  sendChat,
} from './api';
import {
  type ChatView,
  emptyChatView,
  type TurnStatus,
  viewFromHistory,
  withActiveTurn,
  withAssistantMessage,
  withCancelling,
  withError,
  withNotice,
  withTurnEnd,
  withTurnStarted,
  withUserMessage,
} from './chat-state';
import { readSessionHash, sessionHash } from './session-hash';

type AuthState = AuthInfo | null | undefined;

export function App() {
  const [auth, setAuth] = useState<AuthState>(undefined);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<ChatView>(emptyChatView);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState('');

  const eventsRef = useRef<EventSource | null>(null);
  const readyRef = useRef<Promise<void> | null>(null);
  const cancelConnectRef = useRef<(() => void) | null>(null);
  const sessionRef = useRef<string | null>(null);
  const resyncingRef = useRef(false);
  const restoredRef = useRef(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const closeEvents = useCallback(() => {
    cancelConnectRef.current?.();
    cancelConnectRef.current = null;
    eventsRef.current?.close();
    eventsRef.current = null;
    readyRef.current = null;
  }, []);

  const expireAuth = useCallback(
    (message?: string) => {
      closeEvents();
      setAuth(null);
      setLoginError(message ?? null);
      setSessions([]);
      setSelectedId(null);
      sessionRef.current = null;
      restoredRef.current = false;
      setSessionLoading(false);
      setView(emptyChatView());
    },
    [closeEvents],
  );

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await listSessions());
    } catch (error) {
      if (isUnauthorized(error)) {
        expireAuth('登录已过期，请重新登录');
        return;
      }
      setView((current) => withError(current, `会话列表加载失败：${errorMessage(error)}`));
    }
  }, [expireAuth]);

  const loadAuth = useCallback(async () => {
    setAuth(undefined);
    setAuthError(null);
    try {
      const info = await getAuth();
      setAuth(info);
      if (info !== null) {
        await refreshSessions();
      }
    } catch (error) {
      setAuth(null);
      setAuthError(errorMessage(error));
    }
  }, [refreshSessions]);

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);

  useEffect(() => {
    sessionRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => closeEvents, [closeEvents]);

  useEffect(() => {
    const positioned = view.messages.length > 0 || view.phase !== 'idle';
    if (positioned) {
      bottomRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [view.messages.length, view.phase]);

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
        const activeTurnId = readString(data, 'active_turn_id');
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
        const turnId = readString(data, 'turn_id');
        if (turnId === null) {
          return;
        }
        const seq = dshSequence(event, sessionId);
        setView((current) => {
          if (seq !== null && current.historySeq !== null && seq <= current.historySeq) {
            return current;
          }
          return withTurnStarted(current, turnId);
        });
      });

      listen('message.done', (event) => {
        const data = readEventData(event);
        const text = readString(data, 'text');
        if (text === null || text.length === 0) {
          return;
        }
        const turnId = readString(data, 'turn_id');
        const seq = dshSequence(event, sessionId);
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
        const turnId = readString(data, 'turn_id');
        const status = readTurnStatus(data);
        if (turnId === null || status === null) {
          return;
        }
        const message = readString(data, 'message') ?? undefined;
        setView((current) => withTurnEnd(current, turnId, status, message));
        void refreshSessions();
      });

      listen('budget.warning', (event) => {
        const data = readEventData(event);
        const budget = readString(data, 'budget') ?? '预算';
        const used = readNumber(data, 'used');
        const limit = readNumber(data, 'limit');
        const detail =
          used !== null && limit !== null && limit > 0 ? `${budget} ${used}/${limit}` : budget;
        setView((current) => withNotice(current, `预算提醒：${detail}`));
      });

      listen('budget.exceeded', (event) => {
        const data = readEventData(event);
        const hint = readString(data, 'hint') ?? readString(data, 'message') ?? '本轮预算已用尽';
        setView((current) => withNotice(current, hint));
      });

      listen('error', (event) => {
        const data = readEventData(event);
        const message = readString(data, 'message') ?? readString(data, 'code') ?? '本轮失败';
        setView((current) => withError(current, message));
      });

      listen('tool.call', (event) => {
        const data = readEventData(event);
        const name = readString(data, 'name') ?? '工具';
        setView((current) => withNotice(current, `正在调用工具：${name}`));
      });

      listen('tool.result', () => {
        setView((current) => withNotice(current, null));
      });

      listen('session.title', () => {
        void refreshSessions();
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
    [closeEvents, refreshSessions],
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
    [connectEvents],
  );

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
          expireAuth('登录已过期，请重新登录');
          return;
        }
        if (sessionRef.current !== sessionId) {
          return;
        }
        if (error instanceof RpcError && error.code === 4004) {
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
    [closeEvents, connectEvents, expireAuth],
  );

  useEffect(() => {
    if (auth === undefined || auth === null || restoredRef.current) {
      return;
    }
    restoredRef.current = true;
    const sessionId = readSessionHash(window.location.hash);
    if (sessionId !== null) {
      void selectSession(sessionId);
    }
  }, [auth, selectSession]);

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
        expireAuth('登录已过期，请重新登录');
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
    expireAuth,
    input,
    refreshSessions,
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
      if (error instanceof RpcError && error.code === 4004) {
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

  const doLogin = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const value = password.trim();
      if (value.length === 0 || loggingIn) {
        return;
      }
      setLoggingIn(true);
      setLoginError(null);
      try {
        const info = await login(value);
        setAuth(info);
        setPassword('');
        await refreshSessions();
      } catch (error) {
        setLoginError(errorMessage(error));
      } finally {
        setLoggingIn(false);
      }
    },
    [loggingIn, password, refreshSessions],
  );

  const doLogout = useCallback(async () => {
    try {
      await logout();
    } catch {
      // A failed logout still clears local UI state; the cookie may remain.
    }
    writeSessionHash(null);
    expireAuth();
  }, [expireAuth]);

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const selectedSession = useMemo(
    () => sessions.find((session) => session.id === selectedId),
    [selectedId, sessions],
  );

  if (auth === undefined) {
    return <FullScreenMessage title="Marvis PA" body="正在连接 gateway…" />;
  }

  if (auth === null) {
    return (
      <LoginScreen
        password={password}
        setPassword={setPassword}
        onSubmit={doLogin}
        busy={loggingIn}
        error={authError ?? loginError}
        insecure={isInsecureRemote()}
        onRetry={loadAuth}
      />
    );
  }

  const running = view.phase !== 'idle';
  const canSend = !sending && !sessionLoading && !running && input.trim().length > 0;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">M</span>
          <div>
            <strong>Marvis PA</strong>
            <span className="brand-sub">陪跑 agent</span>
          </div>
        </div>

        <button type="button" className="new-chat" onClick={newChat}>
          <span aria-hidden="true">＋</span> 新对话
        </button>

        <nav className="sessions" aria-label="会话列表">
          {sessions.length === 0 ? (
            <p className="muted small">还没有会话</p>
          ) : (
            sessions.map((session) => (
              <button
                type="button"
                key={session.id}
                className={`session-button${session.id === selectedId ? ' active' : ''}`}
                onClick={() => void selectSession(session.id)}
                aria-current={session.id === selectedId ? 'page' : undefined}
              >
                <span className="session-title">{session.title ?? '未命名会话'}</span>
                <span className="session-meta">{formatTime(session.last_event_at)}</span>
              </button>
            ))
          )}
        </nav>

        <div className="account">
          <span className={`dot ${auth.mode === 'local' ? 'local' : 'remote'}`} />
          <span>{auth.mode === 'local' ? '本地模式' : '密码模式'}</span>
          {auth.mode === 'password' ? (
            <button type="button" className="link" onClick={() => void doLogout()}>
              退出
            </button>
          ) : null}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <h1>{selectedSession?.title ?? (selectedId === null ? '新对话' : '会话')}</h1>
            <p className="muted small">
              {selectedId === null
                ? '发送第一条消息后创建会话'
                : `会话 ${selectedId.slice(0, 12)}…`}
            </p>
          </div>
          {running ? (
            <span className="status-pill">
              {view.phase === 'cancelling' ? '正在取消…' : '正在运行'}
            </span>
          ) : null}
        </header>

        <section className="messages" aria-live="polite" aria-busy={running || sessionLoading}>
          {sessionLoading ? <p className="muted center">正在加载会话…</p> : null}
          {!sessionLoading && view.messages.length === 0 ? (
            <div className="empty">
              <h2>今天想推进什么？</h2>
              <p className="muted">
                可以直接聊，也可以从左侧打开一个会话。刷新页面不会丢掉 dsh 日志里的历史。
              </p>
            </div>
          ) : null}

          {view.messages.map((message) => (
            <article key={message.id} className={`message ${message.role}`}>
              <span className="message-role">{message.role === 'user' ? '你' : 'Marvis'}</span>
              <div className="message-text">{message.text}</div>
            </article>
          ))}

          {running && view.phase === 'running' ? (
            <p className="thinking" role="status" aria-label="正在生成">
              <span />
              <span />
              <span />
            </p>
          ) : null}
          <div ref={bottomRef} />
        </section>

        {view.notice !== null ? <div className="banner notice">{view.notice}</div> : null}
        {view.error !== null ? <div className="banner error">{view.error}</div> : null}

        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="sr-only" htmlFor="composer-input">
            输入消息
          </label>
          <textarea
            id="composer-input"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onComposerKeyDown}
            placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"
            rows={3}
            disabled={sessionLoading}
          />
          <div className="composer-actions">
            {view.activeTurnId !== null ? (
              <button
                type="button"
                className="secondary"
                onClick={() => void cancel()}
                disabled={view.phase === 'cancelling'}
              >
                取消本轮
              </button>
            ) : null}
            <button type="submit" className="primary" disabled={!canSend}>
              {sending ? '发送中…' : '发送'}
            </button>
          </div>
        </form>
      </main>
    </div>
  );
}

function LoginScreen(props: {
  readonly password: string;
  readonly setPassword: (value: string) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly busy: boolean;
  readonly error: string | null;
  readonly insecure: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <div className="login-shell">
      <form className="login-card" onSubmit={props.onSubmit}>
        <div className="brand">
          <span className="brand-mark">M</span>
          <div>
            <strong>Marvis PA</strong>
            <span className="brand-sub">远程访问需要登录</span>
          </div>
        </div>

        {props.error !== null ? <p className="banner error">{props.error}</p> : null}
        {props.insecure ? (
          <p className="banner notice">
            当前通过 HTTP 登录，密码会明文传输；远程访问请使用 HTTPS。
          </p>
        ) : null}

        <label htmlFor="password">密码</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          value={props.password}
          onChange={(event) => props.setPassword(event.target.value)}
        />
        <button type="submit" className="primary" disabled={props.busy || props.password === ''}>
          {props.busy ? '登录中…' : '登录'}
        </button>
        <button type="button" className="link" onClick={props.onRetry}>
          重试连接
        </button>
      </form>
    </div>
  );
}

function FullScreenMessage(props: { readonly title: string; readonly body: string }) {
  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="brand">
          <span className="brand-mark">M</span>
          <div>
            <strong>{props.title}</strong>
            <span className="brand-sub">{props.body}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function describeSendError(error: unknown): string {
  if (error instanceof RpcError) {
    switch (error.code) {
      case 4090:
        return '这个会话还有一轮在跑，等它结束再发。';
      case 4004:
        return '会话不存在，请新建对话。';
      case 4091:
        return '消息 id 冲突，请重新发送。';
      case -32602:
        return `请求参数无效：${error.message}`;
      default:
        return `gateway 错误（${error.code}）：${error.message}`;
    }
  }
  return `发送失败：${errorMessage(error)}`;
}

function readEventData(event: MessageEvent): Record<string, unknown> | null {
  if (typeof event.data !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(event.data);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readString(data: Record<string, unknown> | null, key: string): string | null {
  if (data === null) {
    return null;
  }
  const value = data[key];
  return typeof value === 'string' ? value : null;
}

function readNumber(data: Record<string, unknown> | null, key: string): number | null {
  if (data === null) {
    return null;
  }
  const value = data[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readTurnStatus(data: Record<string, unknown> | null): TurnStatus | null {
  const value = readString(data, 'status');
  return value === 'ok' || value === 'cancelled' || value === 'budget' || value === 'error'
    ? value
    : null;
}

function dshSequence(event: MessageEvent, sessionId: string): number | null {
  const id = event.lastEventId;
  if (typeof id !== 'string') {
    return null;
  }
  const prefix = `d:${sessionId}:`;
  if (!id.startsWith(prefix)) {
    return null;
  }
  const seq = Number(id.slice(prefix.length));
  return Number.isSafeInteger(seq) ? seq : null;
}

function isInsecureRemote(): boolean {
  if (window.location.protocol !== 'http:') {
    return false;
  }
  const host = window.location.hostname;
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
}

function writeSessionHash(sessionId: string | null): void {
  const next = sessionHash(sessionId);
  if (window.location.hash === next) {
    return;
  }
  const { pathname, search } = window.location;
  window.history.replaceState(null, '', `${pathname}${search}${next}`);
}

function formatTime(value: string | null): string {
  if (value === null) {
    return '';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
