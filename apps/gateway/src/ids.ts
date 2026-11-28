/** Session ids become directory names in dsh; keep them one safe path segment. */
export function isSafeSessionId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,200}$/.test(value) && value !== '.' && value !== '..';
}

export function isSafeClientMsgId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,200}$/.test(value);
}
