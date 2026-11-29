export interface FullScreenMessageProps {
  readonly title: string;
  readonly body: string;
}

export function FullScreenMessage(props: FullScreenMessageProps) {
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
