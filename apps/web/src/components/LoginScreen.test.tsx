// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps, FormEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoginScreen } from './LoginScreen';

afterEach(cleanup);

function loginProps(
  overrides: Partial<ComponentProps<typeof LoginScreen>> = {},
): ComponentProps<typeof LoginScreen> {
  return {
    password: '',
    setPassword: vi.fn(),
    onSubmit: vi.fn((event: FormEvent) => event.preventDefault()),
    busy: false,
    error: null,
    insecure: false,
    onRetry: vi.fn(),
    ...overrides,
  };
}

describe('LoginScreen', () => {
  it('disables submit until the password is non-empty', () => {
    render(<LoginScreen {...loginProps()} />);
    expect((screen.getByRole('button', { name: '登录' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('reports typed passwords', async () => {
    const user = userEvent.setup();
    const props = loginProps();
    render(<LoginScreen {...props} />);

    await user.type(screen.getByLabelText('密码'), 'x');
    expect(props.setPassword).toHaveBeenCalledWith('x');
  });

  it('submits the form', async () => {
    const user = userEvent.setup();
    const props = loginProps({ password: 'secret' });
    render(<LoginScreen {...props} />);

    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shows the busy label and disables submit while logging in', () => {
    render(<LoginScreen {...loginProps({ password: 'secret', busy: true })} />);
    const button = screen.getByRole('button', { name: '登录中…' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('renders the error, insecure warning, and retry action', async () => {
    const user = userEvent.setup();
    const props = loginProps({ error: '密码错误', insecure: true });
    render(<LoginScreen {...props} />);

    expect(screen.getByText('密码错误')).toBeTruthy();
    expect(screen.getByText(/密码会明文传输/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '重试连接' }));
    expect(props.onRetry).toHaveBeenCalledTimes(1);
  });
});
