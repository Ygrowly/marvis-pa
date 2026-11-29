import { describe, expect, it } from 'vitest';
import { SessionEventBus, type StreamFrame } from './event-bus.js';

function collect(bus: SessionEventBus, sessionId: string) {
  const frames: StreamFrame[] = [];
  const subscription = bus.subscribe(sessionId, undefined, (frame) => frames.push(frame));
  return { frames, subscription };
}

describe('SessionEventBus', () => {
  it('fans out gateway and dsh frames with stable ids', () => {
    const bus = new SessionEventBus(500, 'epoch1');
    const { frames, subscription } = collect(bus, 'session-1');

    bus.publish('session-1', 'turn.start', { turn_id: 't1' });
    bus.publishSessionEvent('session-1', 7, 'message.done', { text: 'hi' });

    expect(frames).toEqual([
      { id: 'g:session-1:epoch1:1', event: 'turn.start', data: { turn_id: 't1' } },
      { id: 'd:session-1:7', event: 'message.done', data: { text: 'hi' } },
    ]);
    subscription.unsubscribe();
  });

  it('replays frames after Last-Event-ID and stays silent for other sessions', () => {
    const bus = new SessionEventBus(500, 'epoch1');
    bus.publish('session-1', 'a', { n: 1 });
    bus.publish('session-1', 'b', { n: 2 });
    const last = bus.publish('session-1', 'c', { n: 3 });

    const heard: StreamFrame[] = [];
    const subscription = bus.subscribe('session-1', 'g:session-1:epoch1:1', (frame) =>
      heard.push(frame),
    );

    expect(subscription.missed).toBe(false);
    expect(subscription.replay.map((frame) => frame.data)).toEqual([{ n: 2 }, { n: 3 }]);
    expect(subscription.replay.at(-1)?.id).toBe(last.id);

    bus.publish('session-2', 'a', { n: 9 });
    expect(heard).toHaveLength(0);
    subscription.unsubscribe();
  });

  it('reports a gap when the id was evicted or came from another process', () => {
    const bus = new SessionEventBus(500, 'epoch1');
    bus.publish('session-1', 'a', {});

    const otherProcess = new SessionEventBus(500, 'epoch2');
    const stale = otherProcess.publish('session-1', 'a', {});

    expect(bus.subscribe('session-1', 'g:session-1:epoch1:999', () => {}).missed).toBe(true);
    expect(bus.subscribe('session-1', stale.id, () => {}).missed).toBe(true);
    expect(bus.subscribe('session-1', 'd:session-1:1', () => {}).missed).toBe(true);
  });

  it('bounds the ring per session', () => {
    const bus = new SessionEventBus(3, 'epoch1');
    bus.publish('session-1', 'a', { n: 1 });
    bus.publish('session-1', 'a', { n: 2 });
    const third = bus.publish('session-1', 'a', { n: 3 });
    bus.publish('session-1', 'a', { n: 4 });

    expect(bus.subscribe('session-1', third.id, () => {}).replay).toHaveLength(1);
    expect(bus.subscribe('session-1', 'g:session-1:epoch1:1', () => {}).missed).toBe(true);
  });

  it('replays the whole ring on a fresh connection when asked', () => {
    const bus = new SessionEventBus(500, 'epoch1');
    bus.publish('session-1', 'a', { n: 1 });
    bus.publish('session-1', 'b', { n: 2 });

    const subscription = bus.subscribe('session-1', undefined, () => {}, { replayAll: true });

    expect(subscription.missed).toBe(false);
    expect(subscription.replay.map((frame) => frame.data)).toEqual([{ n: 1 }, { n: 2 }]);
    subscription.unsubscribe();
  });

  it('prefers Last-Event-ID over replayAll', () => {
    const bus = new SessionEventBus(500, 'epoch1');
    const first = bus.publish('session-1', 'a', { n: 1 });
    bus.publish('session-1', 'b', { n: 2 });

    const subscription = bus.subscribe('session-1', first.id, () => {}, { replayAll: true });

    expect(subscription.replay.map((frame) => frame.data)).toEqual([{ n: 2 }]);
    subscription.unsubscribe();
  });

  it('stops delivering after unsubscribe', () => {
    const bus = new SessionEventBus();
    const frames: StreamFrame[] = [];
    const subscription = bus.subscribe('session-1', undefined, (frame) => frames.push(frame));

    bus.publish('session-1', 'a', {});
    subscription.unsubscribe();
    bus.publish('session-1', 'a', {});

    expect(frames).toHaveLength(1);
  });

  it('rejects an invalid ring size or epoch', () => {
    expect(() => new SessionEventBus(0)).toThrow('maxFrames');
    expect(() => new SessionEventBus(1.5)).toThrow('maxFrames');
    expect(() => new SessionEventBus(1, '')).toThrow('epoch');
  });
});
