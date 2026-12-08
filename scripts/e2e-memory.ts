import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  type FakeCapturedRequest,
  type FakeOpenAiServer,
  requestMessageTexts,
  startFakeOpenAi,
} from './fake-openai.js';

/**
 * M2 session-level E2E: real gateway + real dsh + real CLI against a local
 * fake OpenAI-compatible provider.
 *
 * Covers the parts unit tests cannot: extraction from a live JSONL log, the
 * gateway -> directive -> plugin -> model-request injection path, and the
 * surface replacement of a stale injected block. No real key or network.
 *
 * Run with `pnpm e2e:memory`. Set `MARVIS_E2E_KEEP=1` to keep the temp dir.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_BIN = path.join(repoRoot, 'apps', 'gateway', 'src', 'index.ts');
const CLI_BIN = path.join(repoRoot, 'apps', 'cli', 'src', 'bin.ts');
const REAL_PROFILE = path.join(repoRoot, 'data', 'dsh', 'profiles', 'sdk-minimal');
const PROFILE_FILES = [
  'cordis.yml',
  'cordis.patch.yml',
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
];
const PROFILE_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
const PLUGIN_DIST_FILES = [
  path.join(repoRoot, 'plugins', 'budget-guard', 'dist', 'plugin.js'),
  path.join(repoRoot, 'plugins', 'marvis-tools', 'dist', 'plugin.js'),
  path.join(repoRoot, 'plugins', 'memory-inject', 'dist', 'plugin.js'),
];

const TURN_ONE = '我每周日早上都会去公园跑步，还会记录配速。';
const INJECT_QUERY = '周日早上 公园跑步';
const TURN_TWO = '我下周要去上海出差三天，帮我列个装备清单。';

const GATEWAY_TIMEOUT_MS = 120_000;
const CHAT_TIMEOUT_MS = 180_000;
const CLI_TIMEOUT_MS = 120_000;
const SESSION_END_TIMEOUT_MS = 30_000;

interface ProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

interface ExtractRun {
  readonly id: string;
  readonly status: 'running' | 'completed' | 'failed' | 'skipped';
  readonly trigger: string;
  readonly counts: {
    readonly candidates_created: number;
    readonly candidates_merged: number;
    readonly conflicts_proposed: number;
  };
  readonly model: string | null;
}

interface MemorySummary {
  readonly id: string;
  readonly content: string;
  readonly status: string;
  readonly kind: string;
}

interface MemoryEvidence {
  readonly source_ref: string;
  readonly session_ref: string | null;
  readonly excerpt: string | null;
}

interface MemoryDetail {
  readonly memory: MemorySummary & {
    readonly origin: string;
    readonly authority: string;
    readonly scope_type: string;
    readonly scope_id: string;
  };
  readonly evidence: readonly MemoryEvidence[];
}

interface LogEvent {
  readonly seq?: number;
  readonly type?: string;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: unknown;
}

/** One line of the plugin-owned sidecar trace (`<dshHome>/memory/inject-traces`). */
interface TraceRecord {
  readonly v?: number;
  readonly at?: string;
  readonly session_id?: string;
  readonly kind?: string;
  readonly trace?: Record<string, unknown>;
}

interface ChatTurn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly agentRequests: readonly FakeCapturedRequest[];
}

interface E2eContext {
  readonly fake: FakeOpenAiServer;
  readonly gatewayUrl: string;
  readonly dbPath: string;
  readonly dshHome: string;
  readonly tempRoot: string;
  gateway: ChildProcess;
}

let gatewayLogRef: { text(): string } | undefined;
/** Key ids captured so far; printed on failure even without MARVIS_E2E_DEBUG. */
const progress: Record<string, string | number> = {};

async function main(): Promise<void> {
  preflight();
  const tempRoot = path.join(
    os.tmpdir(),
    `marvis-e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const dshHome = path.join(tempRoot, 'dsh');
  const dataDir = path.join(tempRoot, 'data');
  const dbPath = path.join(dataDir, 'marvis.db');
  // R2: prove the run is isolated before anything starts writing.
  assert(!isInside(repoRoot, tempRoot), `temp root must live outside the repo: ${tempRoot}`);
  assert(isInside(tempRoot, dshHome), `DSH_HOME must live under the temp root: ${dshHome}`);
  assert(isInside(tempRoot, dataDir), `MARVIS_DATA_DIR must live under the temp root: ${dataDir}`);
  assert(isInside(tempRoot, dbPath), `MARVIS_DB_PATH must live under the temp root: ${dbPath}`);
  progress.temp_root = tempRoot;

  const gatewayPort = await freePort();
  const fake = await startFakeOpenAi();
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
  let gateway: ChildProcess | undefined;

  try {
    mkdirSync(dataDir, { recursive: true });
    prepareProfile(dshHome, fake.url);

    const env = buildBaseEnv({
      DSH_HOME: dshHome,
      MARVIS_DATA_DIR: dataDir,
      MARVIS_DB_PATH: dbPath,
      MARVIS_WEB_DIST: path.join(tempRoot, 'web-dist'),
      PORT: String(gatewayPort),
      HOST: '127.0.0.1',
      AUTH_MODE: 'local',
      OPENCODE_API_KEY: 'fake-provider-key',
      MARVIS_EXTRACT_BASE_URL: fake.url,
      MARVIS_EXTRACT_API_KEY: 'fake-extract-key',
      MARVIS_EXTRACT_MODEL: 'fake-extract-model',
      MARVIS_PROVIDER: 'opencode-go',
      MARVIS_MODEL: 'deepseek-v4.1-flash',
      MARVIS_DSH_PROFILE: 'sdk-minimal',
      MARVIS_WORKSPACE: repoRoot,
      MARVIS_DSH_INIT_TIMEOUT_MS: String(GATEWAY_TIMEOUT_MS),
    });
    gateway = spawnNode(GATEWAY_BIN, env);
    const gatewayLogs = captureLogs(gateway);
    gatewayLogRef = gatewayLogs;
    const context: E2eContext = { fake, gatewayUrl, dbPath, dshHome, tempRoot, gateway };

    stage('wait for gateway');
    await waitForHealth(gateway, gatewayUrl, gatewayLogs);

    stage('session A: manual extraction');
    const sessionA = await chat(context, env, TURN_ONE);
    progress.session_a = sessionA.sessionId;
    const extractRun = await cliJson<ExtractRun>(env, 'memory', 'extract', sessionA.sessionId);
    assert(extractRun.status === 'completed', `manual extract status ${extractRun.status}`);
    assert(
      extractRun.counts.candidates_created >= 1,
      `manual extract created ${extractRun.counts.candidates_created} candidates`,
    );
    assert(extractRun.model === 'fake-extract-model', `extract model ${String(extractRun.model)}`);

    const candidates = await cliJson<{ memories: readonly MemorySummary[] }>(
      env,
      'memory',
      'list',
      '--status',
      'candidate',
    );
    const candidate = candidates.memories.find((memory) => memory.content.startsWith('用户自述：'));
    assert(candidate !== undefined, 'no candidate derived from the chat turn');
    progress.candidate = candidate.id;
    const detail = await cliJson<MemoryDetail>(env, 'memory', 'show', candidate.id);
    assert(detail.memory.status === 'candidate', `candidate status ${detail.memory.status}`);
    assert(detail.memory.origin === 'inferred', `candidate origin ${detail.memory.origin}`);
    const evidence = detail.evidence[0];
    assert(evidence !== undefined, 'candidate has no evidence');
    progress.evidence = evidence.source_ref;
    const sourceSeq = parseSourceSeq(evidence.source_ref, sessionA.sessionId);
    assert(sourceSeq !== null, `evidence source_ref ${evidence.source_ref}`);
    const eventsAfterExtract = readSessionEvents(dshHome, sessionA.sessionId);
    const sourceEvent = eventsAfterExtract.find((event) => event.seq === sourceSeq);
    assert(sourceEvent?.type === 'user/message', `source event type ${String(sourceEvent?.type)}`);
    assert(
      eventText(sourceEvent).includes(TURN_ONE),
      'source event text does not match the chat turn',
    );
    assert(
      fake.requests.some(
        (request) =>
          request.kind === 'extract' &&
          requestMessageTexts(request.body).some((text) => text.includes(TURN_ONE)),
      ),
      'fake provider saw no extraction request carrying the chat turn',
    );

    stage('session A: injection delivered to the model request');
    const confirmed = await cliJson<MemoryDetail>(env, 'memory', 'confirm', candidate.id);
    assert(confirmed.memory.status === 'active', `confirmed status ${confirmed.memory.status}`);
    const injectionTurn = await chat(context, env, INJECT_QUERY, sessionA.sessionId);
    if (process.env.MARVIS_E2E_DEBUG === '1') {
      console.error(
        `[debug] candidate=${candidate.id} agent_requests=${injectionTurn.agentRequests.length} total=${context.fake.requests.length}`,
      );
      console.error(`[debug] cli stdout=${JSON.stringify(injectionTurn.stdout)}`);
      console.error(`[debug] cli stderr=${JSON.stringify(injectionTurn.stderr)}`);
      for (const request of context.fake.requests) {
        const texts = requestMessageTexts(request.body);
        console.error(
          `[debug] kind=${request.kind} messages=${request.body.messages?.length ?? 0} has_mem=${texts.some((text) => text.includes('[mem:'))} has_block=${texts.some((text) => text.includes('相关记忆'))}`,
        );
        for (const text of texts) {
          if (text.includes('相关记忆') || text.includes('[mem:')) {
            console.error(`[debug] block_text=${JSON.stringify(text.slice(0, 600))}`);
          }
        }
      }
    }
    const injectionRequestText = injectedText(injectionTurn.agentRequests);
    assert(
      injectionRequestText.includes(`[${candidate.id}]`),
      'model request has no injected memory line',
    );
    assert(
      injectionRequestText.includes(candidate.content),
      'model request has no injected memory content',
    );
    const eventsAfterInjection = readSessionEvents(dshHome, sessionA.sessionId);
    const traceFile = traceFilePath(dshHome, sessionA.sessionId);
    assert(existsSync(traceFile), `trace sidecar missing: ${traceFile}`);
    progress.trace_file = traceFile;
    const injectTrace = readTraceRecords(traceFile).find(
      (record) =>
        record.kind === 'inject' && traceFieldArray(record, 'memory_ids').includes(candidate.id),
    );
    assert(injectTrace !== undefined, 'no memory-inject trace');
    const injectedMessageId = traceFieldString(injectTrace, 'message_id');
    assert(injectedMessageId !== null, 'inject trace has no message_id');
    progress.injected_message = injectedMessageId;
    const injectedEvent = eventsAfterInjection.find(
      (event) => event.type === 'user/message' && messageId(event) === injectedMessageId,
    );
    assert(injectedEvent !== undefined, 'injected message is not in the session log');
    assert(typeof injectedEvent.seq === 'number', 'injected message has no seq');
    progress.injected_seq = injectedEvent.seq;

    stage('session A: stale block replaced on the model surface');
    const archived = await cliJson<MemoryDetail>(
      env,
      'memory',
      'archive',
      candidate.id,
      '--reason',
      'E2E stale block',
    );
    assert(archived.memory.status === 'archived', `archived status ${archived.memory.status}`);
    const replacementTurn = await chat(context, env, INJECT_QUERY, sessionA.sessionId);
    const replacementRequestText = injectedText(replacementTurn.agentRequests);
    assert(
      !replacementRequestText.includes(`[${candidate.id}]`),
      'stale memory line is still in the model request',
    );
    assert(
      !replacementRequestText.includes(candidate.content),
      'stale memory content is still in the model request',
    );
    assert(
      replacementRequestText.includes('旧条目已失效'),
      'replacement marker is missing from the model request',
    );
    const eventsAfterReplacement = readSessionEvents(dshHome, sessionA.sessionId);
    const replaceTrace = readTraceRecords(traceFile).find(
      (record) =>
        record.kind === 'replace' &&
        traceFieldString(record, 'replaced_message_id') === injectedMessageId,
    );
    assert(replaceTrace !== undefined, 'no memory-inject-replace trace');
    assert(
      traceFieldArray(replaceTrace, 'stale_ids').includes(candidate.id),
      'replace trace stale_ids does not name the archived memory',
    );
    assert(
      traceFieldNumber(replaceTrace, 'replaced_seq') === injectedEvent.seq,
      'replace trace seq does not match the injected message seq',
    );
    const replacementMessageId = traceFieldString(replaceTrace, 'replacement_message_id');
    assert(replacementMessageId !== null, 'replace trace has no replacement_message_id');
    progress.replacement_message = replacementMessageId;
    const replacementEvent = eventsAfterReplacement.find(
      (event) => event.type === 'user/message' && messageId(event) === replacementMessageId,
    );
    assert(replacementEvent !== undefined, 'replacement message is not in the session log');
    assert(
      surfaceReplacement(replacementEvent) === injectedEvent.seq,
      'replacement surfaceOp does not target the injected message',
    );
    assert(
      eventsAfterReplacement.some(
        (event) => event.seq === injectedEvent.seq && messageId(event) === injectedMessageId,
      ),
      'append-only log lost the original injected message',
    );

    stage('session B: session_end extraction trigger');
    const sessionB = await chat(context, env, TURN_TWO);
    progress.session_b = sessionB.sessionId;
    const extractRequestsBefore = fake.requests.filter(
      (request) => request.kind === 'extract',
    ).length;
    await rpc(env, 'session.archive', { session_id: sessionB.sessionId });
    await waitFor(
      () => sessionEndCompleted(dbPath, sessionB.sessionId),
      SESSION_END_TIMEOUT_MS,
      'session_end extraction did not complete',
    );
    const extractRequestsAfter = fake.requests.filter((request) => request.kind === 'extract');
    assert(
      extractRequestsAfter.length > extractRequestsBefore,
      'session_end extraction made no model call',
    );
    assert(
      extractRequestsAfter.some((request) =>
        requestMessageTexts(request.body).some((text) => text.includes(TURN_TWO)),
      ),
      'session_end extraction prompt did not carry the second session',
    );

    const summary = {
      fake_provider: fake.url,
      gateway: gatewayUrl,
      temp_root: tempRoot,
      session_a: sessionA.sessionId,
      candidate: candidate.id,
      evidence: evidence.source_ref,
      injected_message: injectedMessageId,
      injected_seq: injectedEvent.seq,
      replacement_message: replacementMessageId,
      session_b: sessionB.sessionId,
      fake_requests: {
        agent: fake.requests.filter((request) => request.kind === 'agent').length,
        extract: fake.requests.filter((request) => request.kind === 'extract').length,
      },
    };
    console.log('e2e:memory PASS');
    for (const [key, value] of Object.entries(summary)) {
      console.log(`  ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    }
  } finally {
    await stopChild(gateway);
    await fake.close();
    if (process.env.MARVIS_E2E_KEEP === '1') {
      console.log(`e2e:memory kept temp dir: ${tempRoot}`);
    } else {
      await cleanupTemp(tempRoot, dshHome);
    }
  }
}

function stage(name: string): void {
  console.log(`▶ ${name}`);
}

async function chat(
  context: E2eContext,
  env: NodeJS.ProcessEnv,
  text: string,
  sessionId?: string,
): Promise<ChatTurn> {
  const before = context.fake.requests.length;
  const args = ['chat', ...(sessionId === undefined ? [] : ['--session', sessionId]), text];
  const result = await runCli(env, args);
  if (result.timedOut) {
    throw new Error(`CLI chat timed out after ${CHAT_TIMEOUT_MS}ms`);
  }
  if (result.code !== 0) {
    throw new Error(`CLI chat failed (${String(result.code)}): ${tail(result.stderr)}`);
  }
  const match = /session (\S+)\s+turn (\S+)/.exec(result.stderr);
  if (match === null) {
    throw new Error(`CLI chat printed no session/turn line: ${tail(result.stderr)}`);
  }
  const printedSession = match[1];
  const turnId = match[2];
  if (printedSession === undefined || turnId === undefined) {
    throw new Error('CLI chat session/turn line is incomplete');
  }
  if (sessionId !== undefined && printedSession !== sessionId) {
    throw new Error(`CLI chat used session ${printedSession}, expected ${sessionId}`);
  }
  return {
    sessionId: printedSession,
    turnId,
    stdout: result.stdout,
    stderr: result.stderr,
    agentRequests: context.fake.requests
      .slice(before)
      .filter((request) => request.kind === 'agent'),
  };
}

function runCli(env: NodeJS.ProcessEnv, args: readonly string[]): Promise<ProcessResult> {
  return runNode(CLI_BIN, args, env, CLI_TIMEOUT_MS);
}

async function cliJson<T>(env: NodeJS.ProcessEnv, ...args: string[]): Promise<T> {
  const result = await runCli(env, [...args, '--json']);
  if (result.timedOut) {
    throw new Error(`CLI ${args.join(' ')} timed out`);
  }
  if (result.code !== 0) {
    throw new Error(
      `CLI ${args.join(' ')} failed (${String(result.code)}): ${tail(result.stderr)}`,
    );
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new Error(`CLI ${args.join(' ')} printed invalid JSON: ${tail(result.stdout)}`);
  }
}

async function rpc(env: NodeJS.ProcessEnv, method: string, params: unknown): Promise<unknown> {
  const response = await fetch(`${env.MARVIS_GATEWAY_URL ?? ''}/api/v1/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  assert(response.status === 200, `rpc ${method} HTTP ${response.status}`);
  const payload = (await response.json()) as {
    result?: unknown;
    error?: { message?: unknown };
  };
  if (payload.error !== undefined) {
    throw new Error(`rpc ${method} failed: ${String(payload.error.message ?? 'unknown')}`);
  }
  return payload.result;
}

function buildBaseEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'DSH_HOME',
    'MARVIS_DATA_DIR',
    'MARVIS_DB_PATH',
    'MARVIS_WEB_DIST',
    'PORT',
    'HOST',
    'AUTH_MODE',
    'OPENCODE_API_KEY',
    'MARVIS_EXTRACT_BASE_URL',
    'MARVIS_EXTRACT_API_KEY',
    'MARVIS_EXTRACT_MODEL',
    'MARVIS_EXTRACT_TIMEOUT_MS',
    'MARVIS_MASTERY_BASE_URL',
    'MARVIS_MASTERY_API_KEY',
    'MARVIS_MASTERY_MODEL',
    'MARVIS_MASTERY_JUDGE_MODEL',
    'MARVIS_PROVIDER',
    'MARVIS_MODEL',
    'MARVIS_DSH_PROFILE',
    'MARVIS_WORKSPACE',
    'MARVIS_DSH_INIT_TIMEOUT_MS',
    'MARVIS_GATEWAY_URL',
    'MARVIS_CONFIG',
  ]) {
    delete env[key];
  }
  Object.assign(env, overrides);
  env.NO_COLOR = '1';
  env.MARVIS_GATEWAY_URL = `http://127.0.0.1:${overrides.PORT ?? '0'}`;
  env.MARVIS_CONFIG = path.join(overrides.MARVIS_DATA_DIR ?? os.tmpdir(), 'cli-config.json');
  return env;
}

/**
 * Check the local prerequisites once, with an actionable message. `data/dsh` is
 * git-ignored and the plugins are loaded from their built `dist/`, so a clean
 * checkout fails here instead of deep inside the dsh startup.
 */
function preflight(): void {
  if (!existsSync(REAL_PROFILE)) {
    throw new Error(
      `dsh profile not found: ${REAL_PROFILE}. data/dsh is a local, git-ignored prerequisite; ` +
        'prepare the sdk-minimal profile once (see docs/OVERVIEW.md).',
    );
  }
  const missing = PROFILE_FILES.filter((file) => !existsSync(path.join(REAL_PROFILE, file)));
  if (!existsSync(path.join(REAL_PROFILE, 'node_modules'))) {
    missing.push('node_modules');
  }
  if (missing.length > 0) {
    throw new Error(`dsh profile is incomplete: ${REAL_PROFILE} (missing ${missing.join(', ')})`);
  }
  const missingDist = PLUGIN_DIST_FILES.filter((file) => !existsSync(file));
  if (missingDist.length > 0) {
    throw new Error(
      `plugin dist missing: ${missingDist.join(', ')}; run "pnpm e2e:memory" (builds plugins first)`,
    );
  }
}

/** `path.relative` says whether `child` lies strictly under `parent`. */
function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  if (relative.length === 0 || path.isAbsolute(relative)) {
    return false;
  }
  return relative.split(path.sep)[0] !== '..';
}

/** The trace sidecar path exactly as the plugin names it. */
function traceFilePath(dshHome: string, sessionId: string): string {
  assert(/^[A-Za-z0-9._-]+$/u.test(sessionId), `unexpected session id shape: ${sessionId}`);
  return path.join(dshHome, 'memory', 'inject-traces', `${sessionId}.jsonl`);
}

function prepareProfile(dshHome: string, fakeBaseUrl: string): void {
  const target = path.join(dshHome, 'profiles', 'sdk-minimal');
  mkdirSync(target, { recursive: true });
  for (const file of PROFILE_FILES) {
    copyFileSync(path.join(REAL_PROFILE, file), path.join(target, file));
  }
  const patchPath = path.join(target, 'cordis.patch.yml');
  const original = readFileSync(patchPath, 'utf8');
  const patched = original.replace(PROFILE_BASE_URL, fakeBaseUrl);
  assert(patched !== original, 'profile patch did not contain the production baseURL');
  writeFileSync(patchPath, patched, 'utf8');
  symlinkSync(
    path.join(REAL_PROFILE, 'node_modules'),
    path.join(target, 'node_modules'),
    'junction',
  );
}

function removeProfileLink(dshHome: string): boolean {
  const link = path.join(dshHome, 'profiles', 'sdk-minimal', 'node_modules');
  try {
    if (existsSync(link)) {
      // rmdir removes a junction itself; rmSync(recursive) must never be
      // allowed to walk into the real profile's node_modules.
      rmdirSync(link);
    }
    return true;
  } catch {
    return false;
  }
}

/** Never recurse into the real profile through the junction. */
async function cleanupTemp(tempRoot: string, dshHome: string): Promise<void> {
  if (!removeProfileLink(dshHome)) {
    console.warn(`e2e:memory could not remove profile junction; kept temp dir: ${tempRoot}`);
    return;
  }
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 5) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`e2e:memory could not delete temp dir (${message}); kept: ${tempRoot}`);
        return;
      }
      // Windows releases handles shortly after the process tree exits.
      await delay(500);
    }
  }
}

async function waitForHealth(
  child: ChildProcess,
  gatewayUrl: string,
  logs: { text(): string },
): Promise<void> {
  const deadline = Date.now() + GATEWAY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`gateway exited (${String(child.exitCode)}):\n${tail(logs.text())}`);
    }
    try {
      const response = await fetch(`${gatewayUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) {
        const body = (await response.json()) as { ok?: unknown; db?: unknown };
        if (body.ok === true && body.db === 'ok') {
          return;
        }
      }
    } catch {
      // Not listening yet.
    }
    await delay(500);
  }
  throw new Error(`gateway did not become healthy in ${GATEWAY_TIMEOUT_MS}ms`);
}

function readSessionEvents(dshHome: string, sessionId: string): LogEvent[] {
  const file = findSessionLog(dshHome, sessionId);
  if (file === null) {
    throw new Error(`session log not found for ${sessionId}`);
  }
  const events: LogEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      events.push(JSON.parse(trimmed) as LogEvent);
    } catch {
      // A trailing partial line is a crash artifact; the log is append-only.
    }
  }
  return events;
}

function findSessionLog(dshHome: string, sessionId: string): string | null {
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!existsSync(sessionsRoot)) {
    return null;
  }
  for (const project of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) {
      continue;
    }
    const candidate = path.join(sessionsRoot, project.name, sessionId, 'session.v4.jsonl');
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function eventText(event: LogEvent | undefined): string {
  if (event === undefined) {
    return '';
  }
  const data = event.data as { content?: unknown } | undefined;
  const content = data?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((block) =>
      typeof block === 'object' &&
      block !== null &&
      typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : '',
    )
    .join('\n');
}

function injectedText(requests: readonly FakeCapturedRequest[]): string {
  return requests.flatMap((request) => requestMessageTexts(request.body)).join('\n');
}

function messageId(event: LogEvent): string | null {
  const data = event.data as { id?: unknown } | undefined;
  return typeof data?.id === 'string' ? data.id : null;
}

function surfaceReplacement(event: LogEvent): number | null {
  const op = event.surfaceOp as { op?: unknown; startSeq?: unknown; endSeq?: unknown } | undefined;
  if (op?.op !== 'replace' || typeof op.startSeq !== 'number' || typeof op.endSeq !== 'number') {
    return null;
  }
  if (op.startSeq !== op.endSeq) {
    return null;
  }
  return op.startSeq;
}

/**
 * The plugin owns its trace sidecar; `appendPluginRecord` is a dsh-internal
 * experimental API and a linked plugin does not share the harness's Session
 * module instance, so the trace lives beside the directive directory instead.
 */
function readTraceRecords(file: string): TraceRecord[] {
  if (!existsSync(file)) {
    return [];
  }
  const records: TraceRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed) as TraceRecord);
    } catch {
      // A trailing partial line is a crash artifact.
    }
  }
  return records;
}

function traceFieldString(record: TraceRecord | undefined, key: string): string | null {
  const value = record?.trace?.[key];
  return typeof value === 'string' ? value : null;
}

function traceFieldNumber(record: TraceRecord | undefined, key: string): number | null {
  const value = record?.trace?.[key];
  return typeof value === 'number' ? value : null;
}

function traceFieldArray(record: TraceRecord | undefined, key: string): Array<string | number> {
  const value = record?.trace?.[key];
  return Array.isArray(value)
    ? value.filter(
        (item): item is string | number => typeof item === 'string' || typeof item === 'number',
      )
    : [];
}

function parseSourceSeq(sourceRef: string, sessionId: string): number | null {
  const prefix = `${sessionId}:`;
  if (!sourceRef.startsWith(prefix)) {
    return null;
  }
  const raw = sourceRef.slice(prefix.length);
  if (!/^\d+$/u.test(raw)) {
    return null;
  }
  return Number(raw);
}

function sessionEndCompleted(dbPath: string, sessionId: string): boolean {
  if (!existsSync(dbPath)) {
    return false;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `
          SELECT 1 AS present
          FROM memory_extract_runs
          WHERE session_id = ? AND trigger = 'session_end' AND status = 'completed'
          LIMIT 1
        `,
      )
      .get(sessionId) as { present?: number } | undefined;
    return row?.present === 1;
  } catch {
    // The gateway may be mid-write; retry on the next poll.
    return false;
  } finally {
    db.close();
  }
}

function spawnNode(script: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function captureLogs(child: ChildProcess): { text(): string } {
  let buffer = '';
  const append = (chunk: unknown) => {
    buffer = (buffer + String(chunk)).slice(-20_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return { text: () => buffer };
}

function runNode(
  script: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout = (stdout + String(chunk)).slice(-100_000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-100_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${String(error)}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null) {
    return;
  }
  child.kill();
  if (await waitForExit(child, 5_000)) {
    return;
  }
  if (process.platform === 'win32' && child.pid !== undefined) {
    // dsh runs as a grandchild under the gateway; kill the tree so Windows
    // releases file handles before the temp-dir cleanup runs.
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
  await waitForExit(child, 5_000);
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

async function waitFor(check: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await delay(250);
  }
  throw new Error(message);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate a gateway port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tail(text: string, limit = 4_000): string {
  return text.length <= limit ? text : text.slice(-limit);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`e2e:memory FAIL: ${message}`);
  // R7: a failing run prints the ids reached so far, not only under a debug env.
  if (Object.keys(progress).length > 0) {
    console.error(`e2e:memory progress: ${JSON.stringify(progress)}`);
  }
  const logs = gatewayLogRef?.text();
  if (logs !== undefined && logs.length > 0) {
    console.error(`--- gateway log tail ---\n${tail(logs, 8_000)}`);
  }
  process.exitCode = 1;
});
