import { pathToFileURL } from 'node:url';

const DEFAULT_GATEWAY = 'http://127.0.0.1:8787';

async function readJson(res: Response): Promise<unknown> {
  if (!res.ok) {
    throw new Error(`gateway ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

function usage(): string {
  return `marvis — CLI for Marvis PA

usage:
  marvis health
  marvis echo <text>

env:
  MARVIS_GATEWAY_URL  gateway base URL (default ${DEFAULT_GATEWAY})`;
}

export async function run(
  argv: string[],
  baseUrl = process.env.MARVIS_GATEWAY_URL ?? DEFAULT_GATEWAY,
) {
  const [command, ...rest] = argv;

  if (!command || command === 'help' || command === '--help') {
    console.log(usage());
    return 0;
  }

  if (command === 'health') {
    console.log(JSON.stringify(await readJson(await fetch(`${baseUrl}/api/v1/health`)), null, 2));
    return 0;
  }

  if (command === 'echo') {
    const body = JSON.stringify({
      id: crypto.randomUUID(),
      method: 'echo',
      params: { text: rest.join(' ') },
    });
    const res = await fetch(`${baseUrl}/api/v1/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    console.log(JSON.stringify(await readJson(res), null, 2));
    return 0;
  }

  console.error(`unknown command: ${command}`);
  console.error(usage());
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
