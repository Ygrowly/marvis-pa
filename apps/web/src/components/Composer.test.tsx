// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer } from './Composer';

afterEach(cleanup);

function composerProps(
  overrides: Partial<ComponentProps<typeof Composer>> = {},
): ComponentProps<typeof Composer> {
  return {
    input: 'hello',
    onInputChange: vi.fn(),
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    sending: false,
    sessionLoading: false,
    activeTurnId: null,
    phase: 'idle',
    ...overrides,
  };
}

describe('Composer', () => {
  it('disables send when the input is blank', () => {
    render(<Composer {...composerProps({ input: '   ' })} />);
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('disables send while sending, loading a session, or running a turn', () => {
    for (const overrides of [
      { sending: true },
      { sessionLoading: true },
      { phase: 'running' as const },
    ]) {
      const { unmount } = render(<Composer {...composerProps(overrides)} />);
      expect((screen.getByRole('button', { name: /发送/ }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      unmount();
    }
  });

  it('sends on Enter but not Shift+Enter', () => {
    const props = composerProps();
    render(<Composer {...props} />);
    const input = screen.getByLabelText('输入消息');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onSubmit).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('does not send while an IME composition is active', () => {
    const props = composerProps();
    render(<Composer {...props} />);
    fireEvent.keyDown(screen.getByLabelText('输入消息'), { key: 'Enter', isComposing: true });
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it('reports input changes and submits from the send button', async () => {
    const user = userEvent.setup();
    const props = composerProps({ input: 'hi' });
    render(<Composer {...props} />);

    await user.type(screen.getByLabelText('输入消息'), '!');
    expect(props.onInputChange).toHaveBeenCalledWith('hi!');

    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('hides cancel without an active turn and calls it while running', async () => {
    const user = userEvent.setup();
    const idle = render(<Composer {...composerProps()} />);
    expect(screen.queryByRole('button', { name: '取消本轮' })).toBeNull();
    idle.unmount();

    const props = composerProps({ activeTurnId: 'turn-1', phase: 'running' });
    render(<Composer {...props} />);
    await user.click(screen.getByRole('button', { name: '取消本轮' }));
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it('disables cancel while the cancellation is in flight', () => {
    render(<Composer {...composerProps({ activeTurnId: 'turn-1', phase: 'cancelling' })} />);
    const button = screen.getByRole('button', { name: '取消本轮' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
