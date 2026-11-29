/** Format a session timestamp for the sidebar. */
export function formatTime(value: string | null): string {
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

/** Plain HTTP is only safe when the browser and gateway are on the same machine. */
export function isInsecureRemote(): boolean {
  if (window.location.protocol !== 'http:') {
    return false;
  }
  const host = window.location.hostname;
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
}
