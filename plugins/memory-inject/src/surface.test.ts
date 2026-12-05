import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  deriveEventMessage,
  foldSurface,
  Session,
  type SessionEvent,
  SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session';
import { describe, expect, it } from 'vitest';

describe('memory-inject surface replacement', () => {
  it('folds a user/message replace over the old block without the plugin', () => {
    const oldBlock = createUserMessage({
      content: [{ type: 'text', text: '旧块' }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block' },
    });
    const newBlock = createUserMessage({
      content: [{ type: 'text', text: '新块' }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block update' },
    });
    const events = [
      {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: oldBlock,
        surfaceOp: 'append',
      },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: newBlock,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
      },
    ] as unknown as SessionEvent[];

    const folded = foldSurface(events);

    expect(folded.nodes).toEqual([1]);
    expect(deriveEventMessage(events[1] as SessionEvent)?.id).toBe(newBlock.id);
  });

  it('accepts the replacement through Session.append and derives only the new block', () => {
    const oldBlock = createUserMessage({
      content: [{ type: 'text', text: '旧块' }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block' },
    });
    const newBlock = createUserMessage({
      content: [{ type: 'text', text: '新块' }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block update' },
    });
    const oldEvent = {
      type: 'user/message',
      seq: 0,
      time: 1,
      data: oldBlock,
      surfaceOp: 'append',
    } as unknown as SessionEvent;

    const session = Session.create(SessionId('session-surface'), [oldEvent]);
    session.append('user/message', newBlock, {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
      sourceEventSeqs: [SessionSeq(0)],
    });

    expect(session.surface.nodes).toHaveLength(1);
    expect(session.surface.nodes).not.toContain(0);
    expect(session.deriveMessages().map((message) => message.id)).toEqual([newBlock.id]);
  });
});
