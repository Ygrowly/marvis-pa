import type { SessionSummary } from '@marvis/shared';
import type { ChatView } from '../chat-state';
import { Composer } from './Composer';
import { MessageList } from './MessageList';

export interface ChatPanelProps {
  readonly selectedId: string | null;
  readonly selectedSession: SessionSummary | undefined;
  readonly view: ChatView;
  readonly sessionLoading: boolean;
  readonly sending: boolean;
  readonly input: string;
  readonly onInputChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}

export function ChatPanel(props: ChatPanelProps) {
  const running = props.view.phase !== 'idle';

  return (
    <main className="main">
      <header className="topbar">
        <div>
          <h1>{props.selectedSession?.title ?? (props.selectedId === null ? '新对话' : '会话')}</h1>
          <p className="muted small">
            {props.selectedId === null
              ? '发送第一条消息后创建会话'
              : `会话 ${props.selectedId.slice(0, 12)}…`}
          </p>
        </div>
        {running ? (
          <span className="status-pill">
            {props.view.phase === 'cancelling' ? '正在取消…' : '正在运行'}
          </span>
        ) : null}
      </header>

      <MessageList view={props.view} sessionLoading={props.sessionLoading} />

      {props.view.notice !== null ? <div className="banner notice">{props.view.notice}</div> : null}
      {props.view.error !== null ? <div className="banner error">{props.view.error}</div> : null}

      <Composer
        input={props.input}
        onInputChange={props.onInputChange}
        onSubmit={props.onSubmit}
        onCancel={props.onCancel}
        sending={props.sending}
        sessionLoading={props.sessionLoading}
        activeTurnId={props.view.activeTurnId}
        phase={props.view.phase}
      />
    </main>
  );
}
