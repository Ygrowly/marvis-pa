import { hashPassword } from './auth.js';

// Read from stdin, not argv: passwords must not land in shell history.
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.from(chunk));
}
const password = Buffer.concat(chunks)
  .toString('utf8')
  // Windows PowerShell 5.1 pipes strings as UTF-8 with a BOM and CRLF.
  .replace(/^\uFEFF/, '')
  .replace(/\r?\n$/, '');

if (password.length === 0) {
  console.error('password required on stdin');
  process.exit(1);
}
console.log(hashPassword(password));
