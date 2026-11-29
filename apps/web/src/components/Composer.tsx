import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { TurnPhase } from '../chat-state';

export interface ComposerProps {
  readonly input: string;
  readonly onInputChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  readonly sending: boolean;
  readonly sessionLoading: boolean;
  readonly activeTurnId: string | null;
  readonly phase: TurnPhase;
}

export function Composer(props: ComposerProps) {
  const running = props.phase !== 'idle';
  const canSend =
    !props.sending && !props.sessionLoading && !running && props.input.trim().length > 0;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      props.onSubmit();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
    >
      <label className="sr-only" htmlFor="composer-input">
        输入消息
      </label>
      <textarea
        id="composer-input"
        value={props.input}
        onChange={(event) => props.onInputChange(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"
        rows={3}
        disabled={props.sessionLoading}
      />
      <div className="composer-actions">
        {props.activeTurnId !== null ? (
          <button
            type="button"
            className="secondary"
            onClick={props.onCancel}
            disabled={props.phase === 'cancelling'}
          >
            取消本轮
          </button>
        ) : null}
        <button type="submit" className="primary" disabled={!canSend}>
          {props.sending ? '发送中…' : '发送'}
        </button>
      </div>
    </form>
  );
}
