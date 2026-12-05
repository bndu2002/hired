/** Toast tests (Phase 6.5): shows on fire, dismissible, auto-dismiss at 5s. */

import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider, useToast, TOAST_AUTO_DISMISS_MS } from '../Toast.js';

function FireButton() {
  const { toast } = useToast();
  return (
    <button type="button" onClick={() => toast('success', 'DM approved.')}>
      fire
    </button>
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Toast', () => {
  it('shows on fire and can be dismissed by the user', async () => {
    render(
      <ToastProvider>
        <FireButton />
      </ToastProvider>,
    );
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'fire' }));
    expect(screen.getByRole('status')).toHaveTextContent('DM approved.');

    await user.click(
      screen.getByRole('button', { name: /dismiss notification/i }),
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('auto-dismisses after 5 seconds (spec § 6.5)', () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <FireButton />
      </ToastProvider>,
    );

    // fireEvent (synchronous) rather than userEvent — userEvent's internal
    // waits fight fake timers.
    fireEvent.click(screen.getByRole('button', { name: 'fire' }));
    expect(screen.getByRole('status')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(TOAST_AUTO_DISMISS_MS + 50);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
