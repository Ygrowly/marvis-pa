import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import { BudgetExtraError, type ExtraBudget } from './budget.js';
import { handleCoachRpc } from './coach-goals-rpc.js';
import type { SqliteCoachGoalsRepository } from './coach-goals-store.js';
import { handleDispatchRpc } from './dispatch-rpc.js';
import type { SqliteDispatchRepository } from './dispatch-store.js';
import { handleEvalRpc } from './eval-rpc.js';
import type { SqliteEvalRepository } from './eval-store.js';
import { isSafeClientMsgId, isSafeSessionId } from './ids.js';
import { handleIssueRpc } from './issue-rpc.js';
import type { SqliteIssueRepository } from './issue-store.js';
import type { MasteryCheckRunner } from './mastery-check.js';
import { handleMasteryRpc } from './mastery-rpc.js';
import type { SqliteMasteryRepository } from './mastery-store.js';
import type { MemoryExtractRunner } from './memory-extract-service.js';
import { handleMemoryRpc } from './memory-rpc.js';
import type { SqliteMemoryRepository } from './memory-store.js';
import { handleProactiveRpc } from './proactive-rpc.js';
import type { SqliteProactiveRepository } from './proactive-store.js';
import { handleReviewRpc } from './review-rpc.js';
import type { SqliteReviewRepository } from './review-store.js';
import {
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  type SessionHistory,
  SessionLogNotFoundError,
} from './session-history.js';
import type {
  SessionListOptions,
  SessionRecord,
  SessionRepository,
  SessionStatus,
} from './session-store.js';
import {
  CancelUnavailableError,
  type ChatService,
  ClientMsgInUseError,
  SessionBusyError,
  SessionNotFoundError,
  TurnNotFoundError,
} from './turn-runner.js';

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccess {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcFailure {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export { RPC_ERROR_CODES };

export type SessionHistoryReader = (
  sessionId: string,
  limit: number,
) => SessionHistory | Promise<SessionHistory>;

export interface RpcDependencies {
  readonly sessions?: SessionRepository;
  readonly chat?: ChatService;
  readonly history?: SessionHistoryReader;
  readonly memory?: SqliteMemoryRepository;
  readonly extract?: MemoryExtractRunner;
  readonly mastery?: SqliteMasteryRepository;
  readonly masteryCheck?: MasteryCheckRunner;
  readonly coach?: SqliteCoachGoalsRepository;
  readonly eval?: SqliteEvalRepository;
  readonly proactive?: SqliteProactiveRepository;
  readonly dispatch?: SqliteDispatchRepository;
  readonly reviews?: SqliteReviewRepository;
  readonly issues?: SqliteIssueRepository;
}

/**
 * JSON-RPC 2.0 over one HTTP endpoint. Application errors use 4xxx; protocol
 * errors use the standard -32xxx range. HTTP stays 200 for RPC-level errors.
 */
export async function handleRpc(
  body: unknown,
  dependencies: RpcDependencies,
): Promise<JsonRpcResponse> {
  const id = readId(body);
  if (!isRecord(body)) {
    return failure(id, RPC_ERROR_CODES.invalidRequest, 'Invalid Request');
  }
  if (
    body.id !== undefined &&
    body.id !== null &&
    typeof body.id !== 'string' &&
    typeof body.id !== 'number'
  ) {
    return failure(null, RPC_ERROR_CODES.invalidRequest, 'Invalid Request');
  }
  if (body.jsonrpc !== '2.0') {
    return failure(id, RPC_ERROR_CODES.invalidRequest, 'jsonrpc must be "2.0"');
  }
  if (typeof body.method !== 'string' || body.method.length === 0) {
    return failure(id, RPC_ERROR_CODES.invalidRequest, 'method must be a non-empty string');
  }

  switch (body.method) {
    case 'session.list':
      return listSessions(id, body.params, dependencies.sessions);
    case 'session.archive':
      return archiveSession(id, body.params, dependencies.sessions, dependencies.extract);
    case 'session.resume':
      return resumeSession(id, body.params, dependencies.sessions);
    case 'session.history':
      return sessionHistory(id, body.params, dependencies.history);
    case 'chat.send':
      return chatSend(id, body.params, dependencies.chat);
    case 'chat.cancel':
      return chatCancel(id, body.params, dependencies.chat);
    case 'memory.list':
    case 'memory.get':
    case 'memory.search':
    case 'memory.extract':
    case 'memory.confirm':
    case 'memory.reject':
    case 'memory.archive':
    case 'memory.forget':
    case 'memory.supersede':
    case 'memory.pin':
    case 'memory.unpin':
    case 'memory.update':
      return handleMemoryRpc(
        body.method,
        id,
        body.params,
        dependencies.memory,
        dependencies.extract,
      );
    case 'mastery.profile_list':
    case 'mastery.profile_clone':
    case 'mastery.profile_update':
    case 'mastery.create_breakpoint':
    case 'mastery.get':
    case 'mastery.list':
    case 'mastery.confirm_key_points':
    case 'mastery.key_points':
    case 'mastery.save_questions':
    case 'mastery.questions':
    case 'mastery.attach_evidence':
    case 'mastery.evidence':
    case 'mastery.contest':
    case 'mastery.due':
    case 'mastery.summary':
    case 'mastery.propose_key_points':
    case 'mastery.generate_questions':
    case 'mastery.check':
      return handleMasteryRpc(
        body.method,
        id,
        body.params,
        dependencies.mastery,
        dependencies.masteryCheck,
      );
    case 'coach.goal_create':
    case 'coach.goal_update':
    case 'coach.goal_list':
    case 'coach.goal_get':
    case 'coach.obstacle_add':
    case 'coach.obstacle_select_main':
    case 'coach.strategy_add':
    case 'coach.breakpoint_propose':
    case 'coach.summary':
      return handleCoachRpc(body.method, id, body.params, dependencies.coach, dependencies.mastery);
    case 'eval.set_list':
    case 'eval.set_get':
    case 'eval.run':
    case 'eval.run_list':
    case 'eval.ab':
    case 'eval.seed':
      return handleEvalRpc(body.method, id, body.params, dependencies.eval);
    case 'proactive.list':
    case 'proactive.authorize':
    case 'proactive.revoke':
    case 'proactive.pause':
    case 'proactive.resume':
    case 'proactive.inbox':
    case 'proactive.read':
    case 'proactive.answer':
    case 'proactive.confirm':
    case 'proactive.badcase':
    case 'proactive.stats':
    case 'proactive.channels':
      return handleProactiveRpc(body.method, id, body.params, dependencies.proactive);
    case 'dispatch.item_add':
    case 'dispatch.item_list':
    case 'dispatch.item_update':
    case 'dispatch.item_drop':
    case 'dispatch.item_carryover':
    case 'dispatch.plan_generate':
    case 'dispatch.plan_get':
    case 'dispatch.plan_update':
    case 'dispatch.plan_confirm':
    case 'dispatch.plan_close':
    case 'dispatch.plan_overdue':
    case 'dispatch.stats':
      return handleDispatchRpc(body.method, id, body.params, dependencies.dispatch);
    case 'review.prepare':
    case 'review.get':
    case 'review.send':
    case 'review.update':
    case 'review.close':
    case 'review.skip':
    case 'review.due':
    case 'review.stats':
    case 'review.mistake_add':
    case 'review.mistake_list':
    case 'review.mistake_update':
      return handleReviewRpc(body.method, id, body.params, dependencies.reviews);
    case 'issue.create':
    case 'issue.get':
    case 'issue.list':
    case 'issue.diagnose':
    case 'issue.add_solutions':
    case 'issue.select_solution':
    case 'issue.schedule':
    case 'issue.follow_up':
    case 'issue.close':
    case 'issue.due':
    case 'issue.stats':
      return handleIssueRpc(body.method, id, body.params, dependencies.issues);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function listSessions(
  id: JsonRpcId,
  params: unknown,
  repository: SessionRepository | undefined,
): Promise<JsonRpcResponse> {
  if (repository === undefined) {
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session index unavailable');
  }
  const options = readListParams(params);
  if (options === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const sessions = await repository.listSessions(options);
    return success(id, { sessions: sessions.map(toApiSession) });
  } catch (error) {
    console.warn(`session.list failed: ${errorMessage(error)}`);
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session index unavailable');
  }
}

async function archiveSession(
  id: JsonRpcId,
  params: unknown,
  repository: SessionRepository | undefined,
  extract: MemoryExtractRunner | undefined,
): Promise<JsonRpcResponse> {
  if (repository === undefined) {
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session index unavailable');
  }
  const sessionId = readSessionIdParams(params);
  if (sessionId === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const archived = await repository.archiveSession(sessionId);
    // Only a real active -> archived transition is a session end; repeated
    // archive calls must not spend another model run.
    if (archived) {
      extract?.extractOnSessionEnd(sessionId);
    }
    return success(id, { archived });
  } catch (error) {
    console.warn(`session.archive failed: ${errorMessage(error)}`);
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session index unavailable');
  }
}

async function resumeSession(
  id: JsonRpcId,
  params: unknown,
  repository: SessionRepository | undefined,
): Promise<JsonRpcResponse> {
  if (repository === undefined) {
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session index unavailable');
  }
  const sessionId = readSessionIdParams(params);
  if (sessionId === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const session = await repository.getSession(sessionId);
    if (session === null) {
      return failure(id, RPC_ERROR_CODES.sessionNotFound, 'Session not found', {
        session_id: sessionId,
      });
    }
    return success(id, { session_id: sessionId, resumed: true });
  } catch (error) {
    console.warn(`session.resume failed: ${errorMessage(error)}`);
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session index unavailable');
  }
}

async function sessionHistory(
  id: JsonRpcId,
  params: unknown,
  history: SessionHistoryReader | undefined,
): Promise<JsonRpcResponse> {
  if (history === undefined) {
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session history unavailable');
  }
  const input = readHistoryParams(params);
  if (input === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const result = await history(input.sessionId, input.limit);
    return success(id, {
      session_id: input.sessionId,
      messages: result.messages,
      last_seq: result.lastSeq,
    });
  } catch (error) {
    if (error instanceof SessionLogNotFoundError) {
      return failure(id, RPC_ERROR_CODES.sessionNotFound, 'Session not found', {
        session_id: error.sessionId,
      });
    }
    console.warn(`session.history failed: ${errorMessage(error)}`);
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Session history unavailable');
  }
}

function readId(body: unknown): JsonRpcId {
  if (!isRecord(body)) {
    return null;
  }
  const id = body.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

async function chatSend(
  id: JsonRpcId,
  params: unknown,
  chat: ChatService | undefined,
): Promise<JsonRpcResponse> {
  if (chat === undefined) {
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Chat unavailable');
  }
  const input = readChatSendParams(params);
  if (input === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const result = await chat.send(input);
    return success(id, {
      turn_id: result.turnId,
      session_id: result.sessionId,
      ...(result.replayed === true ? { replayed: true } : {}),
    });
  } catch (error) {
    if (error instanceof BudgetExtraError) {
      return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
    }
    if (error instanceof SessionBusyError) {
      return failure(id, RPC_ERROR_CODES.sessionBusy, 'Session busy', {
        session_id: error.sessionId,
      });
    }
    if (error instanceof SessionNotFoundError) {
      return failure(id, RPC_ERROR_CODES.sessionNotFound, 'Session not found', {
        session_id: error.sessionId,
      });
    }
    if (error instanceof ClientMsgInUseError) {
      return failure(id, RPC_ERROR_CODES.clientMsgInUse, 'client_msg_id in use', {
        client_msg_id: error.clientMsgId,
      });
    }
    console.warn(`chat.send failed: ${errorMessage(error)}`);
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Chat unavailable');
  }
}

async function chatCancel(
  id: JsonRpcId,
  params: unknown,
  chat: ChatService | undefined,
): Promise<JsonRpcResponse> {
  if (chat === undefined) {
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Chat unavailable');
  }
  const turnId = readTurnIdParams(params);
  if (turnId === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const result = await chat.cancel(turnId);
    return success(id, {
      cancelled: result.cancelled,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    });
  } catch (error) {
    if (error instanceof TurnNotFoundError) {
      return failure(id, RPC_ERROR_CODES.sessionNotFound, 'Turn not found', {
        turn_id: error.turnId,
      });
    }
    if (error instanceof CancelUnavailableError) {
      return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Cancel unavailable', {
        turn_id: turnId,
      });
    }
    console.warn(`chat.cancel failed: ${errorMessage(error)}`);
    return failure(id, RPC_ERROR_CODES.sessionUnavailable, 'Cancel unavailable');
  }
}

function readChatSendParams(value: unknown): {
  text: string;
  sessionId?: string;
  clientMsgId?: string;
  extraBudget?: ExtraBudget;
} | null {
  if (!isRecord(value) || typeof value.text !== 'string' || value.text.trim().length === 0) {
    return null;
  }

  const sessionId = value.session_id;
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !isSafeSessionId(sessionId))) {
    return null;
  }
  const clientMsgId = value.client_msg_id;
  if (
    clientMsgId !== undefined &&
    (typeof clientMsgId !== 'string' || !isSafeClientMsgId(clientMsgId))
  ) {
    return null;
  }
  const extraBudget = readExtraBudget(value.extra_budget);
  if (extraBudget === null) {
    return null;
  }

  return {
    text: value.text,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(clientMsgId === undefined ? {} : { clientMsgId }),
    ...(extraBudget === undefined ? {} : { extraBudget }),
  };
}

function readExtraBudget(value: unknown): ExtraBudget | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return null;
  }

  const extra: { steps?: number; minutes?: number; tokens?: number } = {};
  for (const key of ['steps', 'minutes', 'tokens'] as const) {
    const raw = value[key];
    if (raw === undefined) {
      continue;
    }
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
      return null;
    }
    extra[key] = raw;
  }
  return extra;
}

function readTurnIdParams(value: unknown): string | null {
  if (!isRecord(value) || typeof value.turn_id !== 'string') {
    return null;
  }
  return isSafeClientMsgId(value.turn_id) ? value.turn_id : null;
}

function readListParams(value: unknown): SessionListOptions | null {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    return null;
  }

  const status = value.status;
  if (status !== undefined && status !== 'active' && status !== 'archived') {
    return null;
  }
  const limit = value.limit;
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
  ) {
    return null;
  }

  return {
    ...(status !== undefined ? { status: status as SessionStatus } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function readSessionIdParams(value: unknown): string | null {
  if (!isRecord(value) || typeof value.session_id !== 'string') {
    return null;
  }
  return isSafeSessionId(value.session_id) ? value.session_id : null;
}

function readHistoryParams(value: unknown): { sessionId: string; limit: number } | null {
  const sessionId = readSessionIdParams(value);
  if (sessionId === null) {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }

  const limit = value.limit;
  if (limit !== undefined) {
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_HISTORY_LIMIT
    ) {
      return null;
    }
    return { sessionId, limit };
  }
  return { sessionId, limit: DEFAULT_HISTORY_LIMIT };
}

function toApiSession(session: SessionRecord) {
  return {
    id: session.id,
    dsh_session_id: session.dshSessionId,
    title: session.title,
    status: session.status,
    last_event_at: session.lastEventAt,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
  };
}

function success(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

function failure(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
