// @vitest-environment jsdom
import type { AuthInfo, SessionSummary } from '@marvis/shared';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import {
  cancelTurn,
  getAuth,
  getHistory,
  listSessions,
  login,
  logout,
  RpcError,
  sendChat,
} from './api';

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    getAuth: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    listSessions: vi.fn(),
    getHistory: vi.fn(),
    sendChat: vi.fn(),
    cancelTurn: vi.fn(),
  };
});

const mockGetAuth = vi.mocked(getAuth);
const mockLogin = vi.mocked(login);
const mockLogout = vi.mocked(logout);
const mockListSessions = vi.mocked(listSessions);
const mockGetHistory = vi.mocked(getHistory);
const mockSendChat = vi.mocked(sendChat);
const mockCancelTurn = vi.mocked(cancelTurn);

type EventListenerFn = (event: MessageEvent) => void;

/** The browser EventSource with a test hook for pushing server frames. */
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState = FakeEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  private readonly listeners = new Map<string, Set<EventListenerFn>>();

  constructor(url: string | URL) {
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (typeof listener !== 'function') {
      return;
    }
    const listeners = this.listeners.get(type) ?? new Set<EventListenerFn>();
    listeners.add(listener as EventListenerFn);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (typeof listener === 'function') {
      this.listeners.get(type)?.delete(listener as EventListenerFn);
    }
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data?: unknown, lastEventId = ''): void {
    if (type === 'open') {
      this.readyState = FakeEventSource.OPEN;
      this.onopen?.(new Event('open'));
    }
    if (type === 'error') {
      this.onerror?.(new Event('error'));
    }
    const event = new MessageEvent(type, {
      data: data === undefined ? '' : JSON.stringify(data),
      lastEventId,
    });
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  static reset(): void {
    FakeEventSource.instances = [];
  }
}

const localAuth: AuthInfo = { mode: 'local', aud: 'local', via: 'loopback' };
const passwordAuth: AuthInfo = { mode: 'password', aud: 'web', via: 'cookie' };

function session(id: string, title: string | null): SessionSummary {
  return { id, title, status: 'active', last_event_at: '2026-11-29T10:00:00.000Z' };
}

beforeEach(() => {
  vi.resetAllMocks();
  FakeEventSource.reset();
  vi.stubGlobal('EventSource', FakeEventSource);
  window.history.replaceState(null, '', '/');
  mockGetAuth.mockResolvedValue(localAuth);
  mockListSessions.mockResolvedValue([]);
  mockGetHistory.mockResolvedValue({ session_id: 'session-1', messages: [], last_seq: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('App', () => {
  it('creates a session and merges the streamed reply', async () => {
    const user = userEvent.setup();
    mockListSessions
      .mockResolvedValueOnce([])
      .mockResolvedValue([session('session-1', '第一次会话')]);
    mockSendChat.mockResolvedValue({ session_id: 'session-1', turn_id: 'turn-1' });

    render(<App />);
    expect(await screen.findByText('今天想推进什么？')).toBeTruthy();

    await user.type(screen.getByLabelText('输入消息'), '你好');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockSendChat).toHaveBeenCalledTimes(1));
    expect(mockSendChat).toHaveBeenCalledWith('你好', undefined, expect.any(String));
    expect(await screen.findByText('正在运行')).toBeTruthy();

    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const source = FakeEventSource.instances[0] as FakeEventSource;
    expect(source.url).toContain('session_id=session-1');
    expect(source.url).toContain('replay=all');

    await act(async () => {
      source.emit('ready', {
        session_id: 'session-1',
        mode: 'local',
        active_turn_id: 'turn-1',
      });
    });
    await act(async () => {
      source.emit('message.done', { turn_id: 'turn-1', text: '你好，我在。' }, 'd:session-1:1');
      source.emit('turn.end', { turn_id: 'turn-1', status: 'ok' }, 'd:session-1:2');
    });

    expect(await screen.findByText('你好，我在。')).toBeTruthy();
    const sessionList = screen.getByRole('navigation', { name: '会话列表' });
    expect(await within(sessionList).findByText('第一次会话')).toBeTruthy();
    expect(screen.queryByText('正在运行')).toBeNull();
  });

  it('shows a mapped send error and leaves the turn idle', async () => {
    const user = userEvent.setup();
    mockSendChat.mockRejectedValue(new RpcError(4090, 'session busy'));

    render(<App />);
    await user.type(await screen.findByLabelText('输入消息'), '你好');
    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText('这个会话还有一轮在跑，等它结束再发。')).toBeTruthy();
    expect(screen.queryByText('正在运行')).toBeNull();
  });

  it('logs in with a password and logs out back to the login screen', async () => {
    const user = userEvent.setup();
    mockGetAuth.mockResolvedValueOnce(null);
    mockLogin.mockResolvedValue(passwordAuth);

    render(<App />);
    expect(await screen.findByText('远程访问需要登录')).toBeTruthy();

    await user.type(screen.getByLabelText('密码'), 'secret');
    await user.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => expect(mockLogin).toHaveBeenCalledWith('secret'));
    expect(await screen.findByText('密码模式')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '退出' }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    expect(await screen.findByLabelText('密码')).toBeTruthy();
  });

  it('keeps the login screen and shows a login error', async () => {
    const user = userEvent.setup();
    mockGetAuth.mockResolvedValueOnce(null);
    mockLogin.mockRejectedValue(new Error('密码错误'));

    render(<App />);
    await user.type(await screen.findByLabelText('密码'), 'wrong');
    await user.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText('密码错误')).toBeTruthy();
    expect(mockListSessions).not.toHaveBeenCalled();
  });

  it('restores a hash session and refills history after a resync', async () => {
    window.location.hash = '#session=session-restored';
    mockListSessions.mockResolvedValue([session('session-restored', '恢复的会话')]);
    mockGetHistory
      .mockResolvedValueOnce({
        session_id: 'session-restored',
        messages: [{ role: 'user', text: '旧问题', seq: 1 }],
        last_seq: 1,
      })
      .mockResolvedValueOnce({
        session_id: 'session-restored',
        messages: [
          { role: 'user', text: '旧问题', seq: 1 },
          { role: 'assistant', text: '补上的回答', seq: 2 },
        ],
        last_seq: 2,
      });

    render(<App />);
    expect(await screen.findByText('旧问题')).toBeTruthy();
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));

    const source = FakeEventSource.instances[0] as FakeEventSource;
    expect(source.url).toContain('session_id=session-restored');

    await act(async () => {
      source.emit('ready', {
        session_id: 'session-restored',
        mode: 'local',
        active_turn_id: null,
      });
    });
    await act(async () => {
      source.emit('resync', {});
    });

    expect(await screen.findByText('补上的回答')).toBeTruthy();
    expect(mockGetHistory).toHaveBeenCalledTimes(2);
  });

  it('cancels the active turn and shows the cancelling state', async () => {
    window.location.hash = '#session=session-cancel';
    mockListSessions.mockResolvedValue([session('session-cancel', null)]);
    mockGetHistory.mockResolvedValue({
      session_id: 'session-cancel',
      messages: [],
      last_seq: null,
    });
    mockCancelTurn.mockResolvedValue({ cancelled: true });

    render(<App />);
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const source = FakeEventSource.instances[0] as FakeEventSource;

    await act(async () => {
      source.emit('ready', {
        session_id: 'session-cancel',
        mode: 'local',
        active_turn_id: 'turn-cancel',
      });
    });

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '取消本轮' }));
    await waitFor(() => expect(mockCancelTurn).toHaveBeenCalledWith('turn-cancel'));
    expect(await screen.findByText('正在取消…')).toBeTruthy();
  });
});
