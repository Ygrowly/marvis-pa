import { useEffect, useRef } from 'react';
import type { ChatView } from '../chat-state';

export interface MessageListProps {
  readonly view: ChatView;
  readonly sessionLoading: boolean;
}

export function MessageList(props: MessageListProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const running = props.view.phase !== 'idle';

  useEffect(() => {
    const positioned = props.view.messages.length > 0 || props.view.phase !== 'idle';
    if (positioned) {
      bottomRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [props.view.messages.length, props.view.phase]);

  return (
    <section className="messages" aria-live="polite" aria-busy={running || props.sessionLoading}>
      {props.sessionLoading ? <p className="muted center">正在加载会话…</p> : null}
      {!props.sessionLoading && props.view.messages.length === 0 ? (
        <div className="empty">
          <h2>今天想推进什么？</h2>
          <p className="muted">
            可以直接聊，也可以从左侧打开一个会话。刷新页面不会丢掉 dsh 日志里的历史。
          </p>
        </div>
      ) : null}

      {props.view.messages.map((message) => (
        <article key={message.id} className={`message ${message.role}`}>
          <span className="message-role">{message.role === 'user' ? '你' : 'Marvis'}</span>
          <div className="message-text">{message.text}</div>
        </article>
      ))}

      {running && props.view.phase === 'running' ? (
        <p className="thinking" role="status" aria-label="正在生成">
          <span />
          <span />
          <span />
        </p>
      ) : null}
      <div ref={bottomRef} />
    </section>
  );
}
