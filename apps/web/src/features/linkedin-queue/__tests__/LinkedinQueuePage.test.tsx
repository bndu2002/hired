/**
 * Approvals view component tests (tasks.md § 8.6).
 *
 * `apiFetch` is mocked at the client layer so the real hooks + Zod schemas
 * stay in play; each test routes responses by URL. Covers both modes
 * (automation vs manual fallback), the approve flow carrying the EDITED
 * text, and the approved-but-unsent section.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '../../../shared/components/Toast.js';
import { LinkedinQueuePage } from '../LinkedinQueuePage.js';

vi.mock('../../../shared/api/client.js', () => ({
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly body: unknown,
    ) {
      super(message);
    }
  },
}));

import { apiFetch } from '../../../shared/api/client.js';

// ─── fixtures ───────────────────────────────────────────────────────────────

const STATUS_ON = {
  enabled: true,
  pausedReason: null,
  sendWindow: '09:30-19:30',
  withinWindow: true,
  running: true,
  caps: {
    connects: { usedToday: 3, dayLimit: 12, usedThisWeek: 7, weekLimit: 40 },
    dms: { usedToday: 1, dayLimit: 10 },
    followups: { usedToday: 0, dayLimit: 10 },
  },
  mcpConfigured: true,
};

const STATUS_PAUSED = {
  ...STATUS_ON,
  enabled: false,
  pausedReason: 'connect for contact 7: [checkpoint] security check required',
};

const STATUS_NO_MCP = { ...STATUS_ON, enabled: false, mcpConfigured: false };

const DM_ITEM = {
  contactId: 1,
  name: 'Aviskha Kalita',
  title: 'Senior Recruiter',
  linkedinUrl: 'https://www.linkedin.com/in/aviskha-kalita',
  runId: 1,
  companyName: 'Uplers',
  jobTitle: 'Full Stack Developer',
  draft: 'Hi Aviskha, original draft text.',
};

function mockApi(status: unknown, queue: unknown) {
  vi.mocked(apiFetch).mockImplementation(async (url: string) => {
    if (url.includes('/linkedin-automation/status')) return status;
    if (url === '/api/linkedin-queue') return queue;
    if (url.includes('/approve-dm')) return { ok: true, from: 'DM_DRAFTED', to: 'DM_APPROVED' };
    throw new Error(`unmocked url: ${url}`);
  });
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <LinkedinQueuePage />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
});

// ─── tests ──────────────────────────────────────────────────────────────────

describe('LinkedinQueuePage — automation mode', () => {
  it('shows the on-banner with cap usage and the Approvals header', async () => {
    mockApi(STATUS_ON, { connect: [], dm: [], approvedDm: [] });
    renderPage();

    expect(await screen.findByText(/Automation on/)).toBeInTheDocument();
    expect(screen.getByText(/Connects 3\/12 today \(7\/40 this week\)/)).toBeInTheDocument();
    expect(screen.getByText('LinkedIn Approvals')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /pause/i })).toBeInTheDocument();
  });

  it('DM drafts render as editable approval cards; approving sends the EDITED text', async () => {
    mockApi(STATUS_ON, { connect: [], dm: [DM_ITEM], approvedDm: [] });
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('tab', { name: /dm/i }));

    const textarea = await screen.findByRole('textbox', {
      name: /DM draft for Aviskha Kalita/i,
    });
    expect(textarea).toHaveValue('Hi Aviskha, original draft text.');

    await user.clear(textarea);
    await user.type(textarea, 'Edited final message.');
    await user.click(
      screen.getByRole('button', { name: /approve — agent sends it/i }),
    );

    await waitFor(() => {
      expect(apiFetch).toHaveBeenCalledWith(
        '/api/approvals/1/approve-dm',
        expect.objectContaining({
          method: 'POST',
          body: { text: 'Edited final message.' },
        }),
      );
    });
  });

  it('approved-but-unsent DMs show in their own section with a cancel action', async () => {
    mockApi(STATUS_ON, { connect: [], dm: [], approvedDm: [DM_ITEM] });
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('tab', { name: /dm/i }));

    expect(
      await screen.findByText(/Approved — waiting to send/i),
    ).toBeInTheDocument();
    expect(screen.getByText('APPROVED — SENDING SOON')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /cancel send/i }),
    ).toBeInTheDocument();
    // Read-only: no textarea in the approved section.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('connect cards are informational — no "Mark connect sent" button', async () => {
    mockApi(STATUS_ON, {
      connect: [{ ...DM_ITEM, draft: undefined }],
      dm: [],
      approvedDm: [],
    });
    renderPage();

    expect(await screen.findByText('AUTO-SEND QUEUED')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /mark connect sent/i }),
    ).not.toBeInTheDocument();
  });
});

describe('LinkedinQueuePage — paused / manual fallback', () => {
  it('paused banner surfaces the breaker reason and offers Resume', async () => {
    mockApi(STATUS_PAUSED, { connect: [], dm: [], approvedDm: [] });
    renderPage();

    expect(await screen.findByText(/Automation paused/)).toBeInTheDocument();
    expect(screen.getByText(/security check required/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /resume/i })).toBeInTheDocument();
  });

  it('paused → DM cards fall back to the manual flow (copy + mark sent)', async () => {
    mockApi(STATUS_PAUSED, { connect: [], dm: [DM_ITEM], approvedDm: [] });
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('tab', { name: /dm/i }));

    expect(
      await screen.findByRole('button', { name: /mark dm sent/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /approve — agent sends it/i }),
    ).not.toBeInTheDocument();
  });

  it('MCP not configured → no banner at all, manual flow', async () => {
    mockApi(STATUS_NO_MCP, { connect: [], dm: [], approvedDm: [] });
    renderPage();

    expect(await screen.findByText('LinkedIn Queue')).toBeInTheDocument();
    expect(screen.queryByText(/Automation on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Automation paused/)).not.toBeInTheDocument();
  });
});
