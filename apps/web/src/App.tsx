import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { type AuthInfo, errorMessage, getAuth, login, logout } from './api';
import { ChatPanel } from './components/ChatPanel';
import { FullScreenMessage } from './components/FullScreenMessage';
import { LoginScreen } from './components/LoginScreen';
import { Sidebar } from './components/Sidebar';
import { isInsecureRemote } from './format';
import { useChatSession } from './hooks/useChatSession';
import { writeSessionHash } from './session-hash';

type AuthState = AuthInfo | null | undefined;

export function App() {
  const [auth, setAuth] = useState<AuthState>(undefined);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  const expireAuth = useCallback((message?: string) => {
    setAuth(null);
    setLoginError(message ?? null);
  }, []);

  const chat = useChatSession({
    enabled: auth !== undefined && auth !== null,
    onUnauthorized: expireAuth,
  });

  const loadAuth = useCallback(async () => {
    setAuth(undefined);
    setAuthError(null);
    try {
      setAuth(await getAuth());
    } catch (error) {
      setAuth(null);
      setAuthError(errorMessage(error));
    }
  }, []);

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);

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
        setAuth(await login(value));
        setPassword('');
      } catch (error) {
        setLoginError(errorMessage(error));
      } finally {
        setLoggingIn(false);
      }
    },
    [loggingIn, password],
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

  const selectedSession = useMemo(
    () => chat.sessions.find((session) => session.id === chat.selectedId),
    [chat.selectedId, chat.sessions],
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
        onRetry={() => void loadAuth()}
      />
    );
  }

  return (
    <div className="app">
      <Sidebar
        auth={auth}
        sessions={chat.sessions}
        selectedId={chat.selectedId}
        onNewChat={chat.newChat}
        onSelectSession={(sessionId) => void chat.selectSession(sessionId)}
        onLogout={() => void doLogout()}
      />
      <ChatPanel
        selectedId={chat.selectedId}
        selectedSession={selectedSession}
        view={chat.view}
        sessionLoading={chat.sessionLoading}
        sending={chat.sending}
        input={chat.input}
        onInputChange={chat.setInput}
        onSubmit={() => void chat.submit()}
        onCancel={() => void chat.cancel()}
      />
    </div>
  );
}
