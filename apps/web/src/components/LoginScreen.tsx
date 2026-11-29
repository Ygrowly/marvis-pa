import type { FormEvent } from 'react';

export interface LoginScreenProps {
  readonly password: string;
  readonly setPassword: (value: string) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly busy: boolean;
  readonly error: string | null;
  readonly insecure: boolean;
  readonly onRetry: () => void;
}

export function LoginScreen(props: LoginScreenProps) {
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
