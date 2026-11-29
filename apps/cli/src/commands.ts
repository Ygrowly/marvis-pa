import {
  type AuthMe,
  GatewayClient,
  type GatewayClientOptions,
  RpcError,
  UnauthorizedError,
} from './client.js';
import { type EffectiveConfig, loadConfig, saveConfig } from './config.js';

export interface CommandIo {
  out(text: string): void;
  err(text: string): void;
}

interface SessionSummary {
  readonly id: string;
  readonly title: string | null;
  readonly status: string;
  readonly last_event_at: string | null;
}

interface SessionsResult {
  readonly sessions: readonly SessionSummary[];
}

interface HistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

interface HistoryResult {
  readonly session_id: string;
  readonly messages: readonly HistoryMessage[];
  readonly last_seq: number | null;
}

interface CancelResult {
  readonly cancelled: boolean;
  readonly reason?: string;
}

export interface LoginOptions {
  readonly url: string;
  readonly configPath: string;
  readonly password?: string;
  readonly readPassword: () => Promise<string>;
  readonly fetchImpl?: GatewayClientOptions['fetchImpl'];
}

export async function runLogin(options: LoginOptions, io: CommandIo): Promise<number> {
  if (isPlaintextRemote(options.url)) {
    io.err(
      'warning: this gateway uses plaintext HTTP; the password and token can be read on the network. Use HTTPS for remote gateways.',
    );
  }

  const client = new GatewayClient({
    baseUrl: options.url,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  let me: AuthMe | null = null;
  try {
    me = await client.authMe();
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) {
      return reportCliError(error, io);
    }
  }

  if (me?.mode === 'local') {
    await saveConfig({ url: options.url }, options.configPath);
    io.out(`local mode: no token needed (${options.url})`);
    return 0;
  }

  let password = options.password;
  if (password === undefined) {
    try {
      password = await options.readPassword();
    } catch (error) {
      io.err(error instanceof Error ? error.message : String(error));
      return 130;
    }
  }
  if (password.length === 0) {
    io.err('password is empty');
    return 1;
  }

  let result: Awaited<ReturnType<GatewayClient['login']>>;
  try {
    result = await client.login(password);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      io.err('invalid password');
      return 1;
    }
    return reportCliError(error, io);
  }

  if (result.mode === 'local') {
    await saveConfig({ url: options.url }, options.configPath);
    io.out(`local mode: no token needed (${options.url})`);
    return 0;
  }
  await saveConfig({ url: options.url, token: result.token }, options.configPath);
  io.out(`logged in (token expires ${result.expiresAt ?? 'unknown'})`);
  return 0;
}

export async function runLogout(configPath: string, io: CommandIo): Promise<number> {
  const current = await loadConfig(configPath);
  if (current.token === undefined) {
    io.out('not logged in');
    return 0;
  }
  await saveConfig({ url: current.url }, configPath);
  io.out('logged out');
  return 0;
}

export function runConfig(config: EffectiveConfig, io: CommandIo, json = false): number {
  if (json) {
    io.out(
      JSON.stringify(
        {
          gateway: config.url,
          stored_url: config.storedUrl,
          token_set: config.storedToken,
          token_used: config.token !== undefined,
          config_path: config.configPath,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  io.out(`gateway   ${config.url}`);
  if (config.token !== undefined) {
    io.out('token     set');
  } else if (config.storedToken) {
    io.out(`token     set for ${config.storedUrl} (not used for this gateway)`);
  } else {
    io.out('token     not set');
  }
  io.out(`config    ${config.configPath}`);
  return 0;
}

export interface SessionsOptions {
  readonly status?: 'active' | 'archived';
  readonly limit?: number;
  readonly json?: boolean;
}

export async function runSessions(
  client: GatewayClient,
  options: SessionsOptions,
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<SessionsResult>('session.list', {
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });

  if (options.json === true) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  if (result.sessions.length === 0) {
    io.out('no sessions');
    return 0;
  }

  const rows = result.sessions.map((session) => [
    session.id,
    normalizeTitle(session.title),
    session.status,
    session.last_event_at ?? '-',
  ]);
  const headers = ['ID', 'TITLE', 'STATUS', 'LAST EVENT'];
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  io.out(formatRow(headers, widths));
  for (const row of rows) {
    io.out(formatRow(row, widths));
  }
  return 0;
}

export async function runHistory(
  client: GatewayClient,
  sessionId: string,
  options: { readonly limit?: number; readonly json?: boolean },
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<HistoryResult>('session.history', {
    session_id: sessionId,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });

  if (options.json === true) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  if (result.messages.length === 0) {
    io.out('no messages');
    return 0;
  }

  const blocks = result.messages.map((message) => `[${message.role}]\n${message.text}`);
  io.out(blocks.join('\n\n'));
  return 0;
}

export async function runCancel(
  client: GatewayClient,
  turnId: string,
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<CancelResult>('chat.cancel', { turn_id: turnId });
  if (result.cancelled) {
    io.out('cancellation requested');
    return 0;
  }
  if (result.reason === 'finished') {
    io.out('turn already finished');
    return 0;
  }
  io.out('turn not cancelled');
  return 0;
}

export async function runHealth(client: GatewayClient, io: CommandIo): Promise<number> {
  io.out(JSON.stringify(await client.health(), null, 2));
  return 0;
}

export function reportCliError(error: unknown, io: CommandIo): number {
  if (error instanceof UnauthorizedError) {
    io.err('unauthorized: run `marvis login`');
    return 1;
  }
  if (error instanceof RpcError) {
    io.err(`gateway error (${error.code}): ${error.message}`);
    return 1;
  }
  io.err(error instanceof Error ? error.message : String(error));
  return 1;
}

function normalizeTitle(title: string | null): string {
  const normalized = (title ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return '(untitled)';
  }
  return normalized.length > 40 ? `${normalized.slice(0, 37)}...` : normalized;
}

/** Loopback HTTP is the local-mode default; anything else should use TLS. */
function isPlaintextRemote(value: string): boolean {
  const url = new URL(value);
  if (url.protocol !== 'http:') {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') {
    return false;
  }
  return !/^127(?:\.\d{1,3}){3}$/.test(host);
}

function formatRow(cells: readonly string[], widths: readonly number[]): string {
  return cells
    .map((cell, index) => cell.padEnd(widths[index] ?? cell.length))
    .join('  ')
    .trimEnd();
}
