/**
 * Read a password without echoing it. Raw mode is used only on a TTY; piped
 * stdin (CI, password managers) is read to the first newline.
 */
export async function promptPassword(label = 'Password: '): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return readPipedPassword();
  }

  process.stdout.write(label);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');

  return new Promise<string>((resolve, reject) => {
    let value = '';
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdin.off('end', onEnd);
    };
    const finish = () => {
      cleanup();
      process.stdout.write('\n');
      resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          finish();
          return;
        }
        if (char === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('password prompt cancelled'));
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (char >= ' ') {
          value += char;
        }
      }
    };
    const onEnd = () => {
      finish();
    };

    stdin.on('data', onData);
    stdin.on('end', onEnd);
  });
}

async function readPipedPassword(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (text.includes('\n') || text.length > 4096) {
      break;
    }
  }
  return text.split(/\r?\n/, 1)[0] ?? '';
}
