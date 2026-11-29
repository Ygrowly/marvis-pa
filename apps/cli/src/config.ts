import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:8787';
export const CONFIG_FILE_MODE = 0o600;
export const CONFIG_DIR_MODE = 0o700;

export interface CliConfig {
  readonly url: string;
  readonly token?: string;
}

export interface EffectiveConfig {
  readonly url: string;
  readonly token?: string;
  readonly configPath: string;
  readonly storedUrl: string;
  readonly storedToken: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** `MARVIS_CONFIG` wins so tests and portable installs can relocate the file. */
export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MARVIS_CONFIG?.trim();
  if (override !== undefined && override.length > 0) {
    return path.resolve(override);
  }
  const base = env.XDG_CONFIG_HOME?.trim();
  const root = base !== undefined && base.length > 0 ? base : path.join(homedir(), '.config');
  return path.join(root, 'marvis', 'config.json');
}

export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`invalid gateway URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError('gateway URL must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ConfigError('gateway URL must not contain credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new ConfigError('gateway URL must not contain a query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

export async function loadConfig(configPath = resolveConfigPath()): Promise<CliConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return { url: DEFAULT_GATEWAY_URL };
    }
    throw new ConfigError(`cannot read ${configPath}: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`invalid JSON in ${configPath}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`invalid config in ${configPath}`);
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.url !== 'string') {
    throw new ConfigError(`invalid config in ${configPath}: url must be a string`);
  }
  if (
    record.token !== undefined &&
    (typeof record.token !== 'string' || record.token.trim().length === 0)
  ) {
    throw new ConfigError(`invalid config in ${configPath}: token must be a non-empty string`);
  }

  return {
    url: normalizeBaseUrl(record.url),
    ...(typeof record.token === 'string' ? { token: record.token.trim() } : {}),
  };
}

/**
 * Write atomically with owner-only permissions. Windows does not implement
 * POSIX mode bits, so a chmod failure is ignored there only.
 */
export async function saveConfig(
  config: CliConfig,
  configPath = resolveConfigPath(),
): Promise<void> {
  const url = normalizeBaseUrl(config.url);
  const token = config.token?.trim();
  const payload: CliConfig = { url, ...(token ? { token } : {}) };
  const dir = path.dirname(configPath);
  await mkdir(dir, { recursive: true, mode: CONFIG_DIR_MODE });
  await restrictMode(dir, CONFIG_DIR_MODE);

  const temp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: CONFIG_FILE_MODE });
    await restrictMode(temp, CONFIG_FILE_MODE);
    await rename(temp, configPath);
  } catch (error) {
    throw new ConfigError(`cannot write ${configPath}: ${errorMessage(error)}`);
  }
  await restrictMode(configPath, CONFIG_FILE_MODE);
}

/**
 * Resolve URL and token with precedence: `--url` > `MARVIS_GATEWAY_URL` >
 * config file > default. A token is only sent to the URL it was stored for;
 * pointing the CLI at another gateway must not leak it.
 */
export function resolveEffectiveConfig(
  config: CliConfig,
  configPath: string,
  options: { readonly url?: string; readonly env?: NodeJS.ProcessEnv } = {},
): EffectiveConfig {
  const explicit = options.url ?? options.env?.MARVIS_GATEWAY_URL;
  const url = normalizeBaseUrl(explicit ?? config.url);
  const tokenUsed = config.token !== undefined && config.url === url;
  return {
    url,
    ...(tokenUsed ? { token: config.token } : {}),
    configPath,
    storedUrl: config.url,
    storedToken: config.token !== undefined,
  };
}

async function restrictMode(file: string, mode: number): Promise<void> {
  try {
    await chmod(file, mode);
  } catch (error) {
    if (process.platform !== 'win32') {
      throw new ConfigError(`cannot set permissions on ${file}: ${errorMessage(error)}`);
    }
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
