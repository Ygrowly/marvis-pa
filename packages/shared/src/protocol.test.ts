import { describe, expect, it } from 'vitest';
import {
  dshSequence,
  gatewayHttpErrorMessage,
  maxSeq,
  parseRpcEnvelope,
  RPC_ERROR_CODES,
  rpcErrorKind,
} from './protocol.js';

describe('protocol helpers', () => {
  it('reads only dsh-owned event ids', () => {
    expect(dshSequence('d:session-1:12', 'session-1')).toBe(12);
    expect(dshSequence('g:session-1:boot:12', 'session-1')).toBeNull();
    expect(dshSequence('d:session-2:12', 'session-1')).toBeNull();
    expect(dshSequence('d:session-1:nope', 'session-1')).toBeNull();
    expect(dshSequence(undefined, 'session-1')).toBeNull();
  });

  it('merges nullable sequence cursors', () => {
    expect(maxSeq(null, null)).toBeNull();
    expect(maxSeq(null, 3)).toBe(3);
    expect(maxSeq(4, null)).toBe(4);
    expect(maxSeq(4, 3)).toBe(4);
  });

  it('maps RPC error codes to stable client-facing kinds', () => {
    expect(rpcErrorKind(RPC_ERROR_CODES.sessionBusy)).toBe('session_busy');
    expect(rpcErrorKind(RPC_ERROR_CODES.sessionNotFound)).toBe('session_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.clientMsgInUse)).toBe('client_msg_id_in_use');
    expect(rpcErrorKind(RPC_ERROR_CODES.memoryUnavailable)).toBe('memory_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.memoryNotFound)).toBe('memory_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.memoryState)).toBe('memory_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.memoryPermission)).toBe('memory_permission');
    expect(rpcErrorKind(RPC_ERROR_CODES.memoryRejected)).toBe('memory_rejected');
    expect(rpcErrorKind(RPC_ERROR_CODES.masteryUnavailable)).toBe('mastery_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.masteryNotFound)).toBe('mastery_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.masteryState)).toBe('mastery_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.coachUnavailable)).toBe('coach_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.coachNotFound)).toBe('coach_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.coachState)).toBe('coach_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.evalUnavailable)).toBe('eval_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.evalNotFound)).toBe('eval_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.evalState)).toBe('eval_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.proactiveUnavailable)).toBe('proactive_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.proactiveNotFound)).toBe('proactive_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.proactiveState)).toBe('proactive_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.dispatchUnavailable)).toBe('dispatch_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.dispatchNotFound)).toBe('dispatch_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.dispatchState)).toBe('dispatch_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.reviewUnavailable)).toBe('review_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.reviewNotFound)).toBe('review_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.reviewState)).toBe('review_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.issueUnavailable)).toBe('issue_unavailable');
    expect(rpcErrorKind(RPC_ERROR_CODES.issueNotFound)).toBe('issue_not_found');
    expect(rpcErrorKind(RPC_ERROR_CODES.issueState)).toBe('issue_state');
    expect(rpcErrorKind(RPC_ERROR_CODES.invalidParams)).toBe('invalid_params');
    expect(rpcErrorKind(9999)).toBe('unknown');
  });

  it('parses success and error envelopes and rejects malformed ones', () => {
    expect(parseRpcEnvelope({ jsonrpc: '2.0', id: 1, result: { ok: true } })).toEqual({
      ok: true,
      result: { ok: true },
    });
    expect(
      parseRpcEnvelope({
        jsonrpc: '2.0',
        id: 1,
        error: { code: 4090, message: 'Session busy', data: { session_id: 's1' } },
      }),
    ).toEqual({
      ok: false,
      error: { code: 4090, message: 'Session busy', data: { session_id: 's1' } },
    });
    expect(parseRpcEnvelope({ jsonrpc: '1.0', result: 1 })).toBeNull();
    expect(parseRpcEnvelope({ jsonrpc: '2.0', id: 1 })).toBeNull();
    expect(parseRpcEnvelope(null)).toBeNull();
  });

  it('formats gateway HTTP errors with body detail and retry-after', () => {
    expect(gatewayHttpErrorMessage(429, JSON.stringify({ error: 'rate_limited' }), '3')).toBe(
      'gateway 429: rate_limited (retry after 3s)',
    );
    expect(gatewayHttpErrorMessage(500, '', null)).toBe('gateway 500');
    expect(gatewayHttpErrorMessage(502, 'bad gateway', null)).toBe('gateway 502: bad gateway');
  });
});
