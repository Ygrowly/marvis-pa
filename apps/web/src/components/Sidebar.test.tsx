// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '../api';
import { Sidebar } from './Sidebar';

afterEach(cleanup);

function session(id: string, title: string | null): SessionSummary {
  return { id, title, status: 'active', last_event_at: '2026-11-29T10:00:00.000Z' };
}

function sidebarProps(
  overrides: Partial<ComponentProps<typeof Sidebar>> = {},
): ComponentProps<typeof Sidebar> {
  return {
    auth: { mode: 'local', aud: 'local', via: 'loopback' },
    sessions: [],
    selectedId: null,
    onNewChat: vi.fn(),
    onSelectSession: vi.fn(),
    onLogout: vi.fn(),
    ...overrides,
  };
}

describe('Sidebar', () => {
  it('shows the empty state in local mode and starts a new chat', async () => {
    const user = userEvent.setup();
    const props = sidebarProps();
    render(<Sidebar {...props} />);

    expect(screen.getByText('还没有会话')).toBeTruthy();
    expect(screen.getByText('本地模式')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '退出' })).toBeNull();

    await user.click(screen.getByRole('button', { name: /新对话/ }));
    expect(props.onNewChat).toHaveBeenCalledTimes(1);
  });

  it('lists sessions, marks the selected one, and selects another', async () => {
    const user = userEvent.setup();
    const props = sidebarProps({
      sessions: [session('session-1', '第一次会话'), session('session-2', null)],
      selectedId: 'session-1',
    });
    render(<Sidebar {...props} />);

    const current = screen.getByRole('button', { name: /第一次会话/ });
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('未命名会话')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /未命名会话/ }));
    expect(props.onSelectSession).toHaveBeenCalledWith('session-2');
  });

  it('shows the account mode and logs out in password mode', async () => {
    const user = userEvent.setup();
    const props = sidebarProps({
      auth: { mode: 'password', aud: 'web', via: 'cookie' },
    });
    render(<Sidebar {...props} />);

    expect(screen.getByText('密码模式')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '退出' }));
    expect(props.onLogout).toHaveBeenCalledTimes(1);
  });
});
