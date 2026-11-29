import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEFAULT_GATEWAY_URL,
  loadConfig,
  normalizeBaseUrl,
  resolveConfigPath,
  resolveEffectiveConfig,
  saveConfig,
} from './config.js';

const dirs: string[] = [];

function tempConfig(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-cli-config-'));
  dirs.push(dir);
  return path.join(dir, 'marvis', 'config.json');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI config', () => {
  it('returns the default gateway when the file does not exist', async () => {
    await expect(loadConfig(tempConfig())).resolves.toEqual({ url: DEFAULT_GATEWAY_URL });
  });

  it('round-trips the URL and token and restricts the file mode', async () => {
    const configPath = tempConfig();
    await saveConfig({ url: 'http://127.0.0.1:9000/', token: 'token-1' }, configPath);

    await expect(loadConfig(configPath)).resolves.toEqual({
      url: 'http://127.0.0.1:9000',
      token: 'token-1',
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(configPath)).mode & 0o777).toBe(0o700);
    }
  });

  it('rejects malformed config without echoing its contents', async () => {
    const configPath = tempConfig();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{not json');

    await expect(loadConfig(configPath)).rejects.toThrow('invalid JSON');
    fs.writeFileSync(configPath, JSON.stringify({ url: 'ftp://example.com' }));
    await expect(loadConfig(configPath)).rejects.toThrow(ConfigError);
  });

  it('resolves MARVIS_CONFIG and XDG_CONFIG_HOME', () => {
    const target = path.resolve('custom-config.json');
    expect(resolveConfigPath({ MARVIS_CONFIG: 'custom-config.json' })).toBe(target);
    expect(resolveConfigPath({ XDG_CONFIG_HOME: path.join(os.tmpdir(), 'xdg-home') })).toBe(
      path.join(os.tmpdir(), 'xdg-home', 'marvis', 'config.json'),
    );
  });

  it('only sends a stored token to the gateway it was stored for', () => {
    const config = { url: 'https://a.example', token: 'secret-token' };

    expect(resolveEffectiveConfig(config, '/config', {})).toMatchObject({
      url: 'https://a.example',
      token: 'secret-token',
      storedToken: true,
    });
    const other = resolveEffectiveConfig(config, '/config', {
      url: 'https://b.example',
      env: {},
    });
    expect(other).toMatchObject({
      url: 'https://b.example',
      storedUrl: 'https://a.example',
      storedToken: true,
    });
    expect(other.token).toBeUndefined();
  });

  it('normalizes and validates gateway URLs', () => {
    expect(normalizeBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(normalizeBaseUrl('https://example.com/marvis/')).toBe('https://example.com/marvis');
    for (const value of ['not-a-url', 'ftp://example.com', 'https://user:pass@example.com']) {
      expect(() => normalizeBaseUrl(value)).toThrow(ConfigError);
    }
  });
});
