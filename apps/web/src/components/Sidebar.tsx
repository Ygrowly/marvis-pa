import type { AuthInfo, SessionSummary } from '@marvis/shared';
import { formatTime } from '../format';

export interface SidebarProps {
  readonly auth: AuthInfo;
  readonly sessions: readonly SessionSummary[];
  readonly selectedId: string | null;
  readonly onNewChat: () => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onLogout: () => void;
}

export function Sidebar(props: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark">M</span>
        <div>
          <strong>Marvis PA</strong>
          <span className="brand-sub">陪跑 agent</span>
        </div>
      </div>

      <button type="button" className="new-chat" onClick={props.onNewChat}>
        <span aria-hidden="true">＋</span> 新对话
      </button>

      <nav className="sessions" aria-label="会话列表">
        {props.sessions.length === 0 ? (
          <p className="muted small">还没有会话</p>
        ) : (
          props.sessions.map((session) => (
            <button
              type="button"
              key={session.id}
              className={`session-button${session.id === props.selectedId ? ' active' : ''}`}
              onClick={() => props.onSelectSession(session.id)}
              aria-current={session.id === props.selectedId ? 'page' : undefined}
            >
              <span className="session-title">{session.title ?? '未命名会话'}</span>
              <span className="session-meta">{formatTime(session.last_event_at)}</span>
            </button>
          ))
        )}
      </nav>

      <div className="account">
        <span className={`dot ${props.auth.mode === 'local' ? 'local' : 'remote'}`} />
        <span>{props.auth.mode === 'local' ? '本地模式' : '密码模式'}</span>
        {props.auth.mode === 'password' ? (
          <button type="button" className="link" onClick={props.onLogout}>
            退出
          </button>
        ) : null}
      </div>
    </aside>
  );
}
