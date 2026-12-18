/**
 * My Activity component tests for the D11 § 8.8 additions: the automation
 * chip, and the Responses tab (job grouping, sentiment pills, reply cards,
 * expandable thread snapshot).
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MyActivityPage } from '../MyActivityPage.js';

vi.mock('../../../shared/api/client.js', () => ({
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {},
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
    connects: { usedToday: 0, dayLimit: 12, usedThisWeek: 0, weekLimit: 40 },
    dms: { usedToday: 0, dayLimit: 10 },
    followups: { usedToday: 0, dayLimit: 10 },
  },
  mcpConfigured: true,
};

function contact(overrides: Record<string, unknown> = {}) {
  return {
    contactId: 1,
    name: 'Aviskha Kalita',
    title: 'Senior Recruiter',
    selectedForGmail: false,
    selectedForLinkedin: true,
    email: null,
    emailVerified: false,
    linkedinUrl: 'https://www.linkedin.com/in/aviskha-kalita',
    gmailStatus: 'PENDING',
    linkedinStatus: 'REPLIED',
    sentiment: 'POSITIVE',
    intentLabel: 'willing to refer',
    reply: {
      count: 3,
      lastAt: '2026-12-04T10:00:00.000Z',
      lastSnippet: 'Sure, I will refer you!',
      threadSnapshot:
        'Vandana Sharma\nHi Aviskha...\nAviskha Kalita\nSure, I will refer you!',
      threadId: '2-abc==',
      messages: [
        {
          sender: 'you',
          senderName: 'Vandana Sharma',
          at: 'Today · 9:01 PM',
          body: 'Hi Aviskha...',
        },
        {
          sender: 'them',
          senderName: 'Aviskha Kalita',
          at: 'Today · 9:12 PM',
          body: 'Sure, I will refer you!',
        },
      ],
    },
    linkedinDmDraft: 'dm text',
    timeline: {
      linkedin: [
        { label: 'Reply received', at: '2026-12-04T10:00:00.000Z', tone: 'replied' },
      ],
      gmail: [],
    },
    ...overrides,
  };
}

const DISCOVERY_ONLY_JOB = {
  jobKey: 'url:https://example.com/discovery-only',
  runBy: 'manual',
  status: 'COMPLETED',
  markedAsInterview: false,
  lastActivity: '2026-12-01T10:00:00.000Z',
  company: 'Ghost Co',
  jobTitle: 'Never Contacted Role',
  jobUrl: 'https://example.com/discovery-only',
  runIds: [9],
  contacts: [
    contact({
      contactId: 99,
      name: 'Unseen Person',
      selectedForLinkedin: false,
      selectedForGmail: false,
      linkedinStatus: 'PENDING',
      sentiment: null,
      intentLabel: null,
      reply: null,
    }),
  ],
};

const ACTIVITY = {
  tabCounts: { allActivity: 1, responses: 1, interviews: 0 },
  jobs: [
    DISCOVERY_ONLY_JOB,
    {
      jobKey: 'url:https://example.com/job',
      runBy: 'manual',
      status: 'COMPLETED',
      markedAsInterview: false,
      lastActivity: '2026-12-04T10:00:00.000Z',
      company: 'Uplers',
      jobTitle: 'Full Stack Developer - Cloud & Security',
      jobUrl: 'https://example.com/job',
      runIds: [1],
      contacts: [
        contact(),
        contact({
          contactId: 2,
          name: 'Rohit Mehta',
          sentiment: 'NEGATIVE',
          intentLabel: null,
          reply: {
            count: 1,
            lastAt: '2026-12-03T09:00:00.000Z',
            lastSnippet: 'Sorry, we are not hiring.',
            threadSnapshot: null,
          },
        }),
      ],
    },
  ],
};

function renderPage() {
  vi.mocked(apiFetch).mockImplementation(async (url: string) => {
    if (url === '/api/activity') return ACTIVITY;
    if (url.includes('/linkedin-automation/status')) return STATUS_ON;
    if (url.startsWith('/api/activity/')) return { ok: true };
    throw new Error(`unmocked url: ${url}`);
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MyActivityPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
});

// ─── tests ──────────────────────────────────────────────────────────────────

describe('MyActivityPage — § 8.8', () => {
  it('shows the automation chip when MCP is configured', async () => {
    renderPage();
    expect(await screen.findByText('Automation on')).toBeInTheDocument();
  });

  it('hides discovery-only jobs by default; the toggle reveals them (batch feedback #3)', async () => {
    renderPage();
    const user = userEvent.setup();

    expect(await screen.findByText('Uplers')).toBeInTheDocument();
    expect(screen.queryByText('Ghost Co')).not.toBeInTheDocument();

    await user.click(
      screen.getByRole('checkbox', { name: /include runs with no outreach/i }),
    );
    expect(screen.getByText('Ghost Co')).toBeInTheDocument();
  });

  it('expanded jobs list only contacted people, with a count of the rest (batch feedback #2)', async () => {
    renderPage();
    const user = userEvent.setup();

    // Expand the Uplers job (it has 2 contacted + we add none uncontacted
    // there, so also check the discovery-only job's expanded copy).
    await user.click(await screen.findByText('Uplers'));
    expect(screen.getByText('Aviskha Kalita')).toBeInTheDocument();

    await user.click(
      screen.getByRole('checkbox', { name: /include runs with no outreach/i }),
    );
    await user.click(screen.getByText('Ghost Co'));
    expect(screen.queryByText('Unseen Person')).not.toBeInTheDocument();
    expect(
      screen.getByText(/1 contact was discovered but none selected/i),
    ).toBeInTheDocument();
  });

  it('Responses tab shows the job table and expands to recruiter reply cards', async () => {
    renderPage();
    const user = userEvent.setup();

    await user.click(
      await screen.findByRole('tab', { name: /responses/i }),
    );

    // Table row: job + sentiment count pills + View replies toggle.
    expect(screen.getByText(/Uplers/)).toBeInTheDocument();
    expect(screen.getByText('1 positive')).toBeInTheDocument();
    expect(screen.getByText('1 negative')).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /view replies/i });

    await user.click(toggle);

    // Expanded: "N recruiters replied" + per-reply cards with sentiment
    // badge, REPLY INTENT chip and meta line.
    expect(screen.getByText('2 recruiters replied')).toBeInTheDocument();
    expect(screen.getByText('POSITIVE')).toBeInTheDocument();
    expect(screen.getByText('NEGATIVE')).toBeInTheDocument();
    expect(screen.getByText('willing to refer')).toBeInTheDocument();
    expect(screen.getByText(/3 messages · Last reply/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /hide replies/i }),
    ).toBeInTheDocument();
  });

  it('reply-type dropdown narrows the rows (Phase 6.1)', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /responses/i }));
    await user.click(screen.getByRole('button', { name: /view replies/i }));
    expect(screen.getByText('Aviskha Kalita')).toBeInTheDocument();

    // The row stays expanded across filter changes (same jobKey), so the
    // card list re-filters in place.
    const select = screen.getByRole('combobox', { name: /reply type/i });
    await user.selectOptions(select, 'NEGATIVE');
    expect(screen.queryByText('Aviskha Kalita')).not.toBeInTheDocument();
    expect(screen.getByText('Rohit Mehta')).toBeInTheDocument();

    await user.selectOptions(select, 'POSITIVE');
    expect(screen.getByText('Aviskha Kalita')).toBeInTheDocument();
    expect(screen.queryByText('Rohit Mehta')).not.toBeInTheDocument();
  });

  it('thread box opens with the snapshot and deep-links to LinkedIn', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /responses/i }));
    await user.click(screen.getByRole('button', { name: /view replies/i }));

    // Both replied contacts have thread content (snapshot or snippet).
    const threadToggles = screen.getAllByRole('button', {
      name: /view thread/i,
    });
    expect(threadToggles).toHaveLength(2);

    await user.click(threadToggles[0]!);
    // Chrome-free bubbles: sender labels + timestamps, actual text only.
    expect(screen.getByText('You')).toBeInTheDocument();
    expect(screen.getByText('Today · 9:01 PM')).toBeInTheDocument();
    expect(
      screen.getByText(/Hi Aviskha\.\.\./, { exact: false }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText('Sure, I will refer you!').length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByRole('link', { name: /view thread on linkedin/i }),
    ).toHaveAttribute(
      'href',
      'https://www.linkedin.com/messaging/thread/2-abc%3D%3D/',
    );
    expect(
      screen.getByRole('button', { name: /hide thread/i }),
    ).toBeInTheDocument();
  });

  it('Interview Board: "Yes, I Did" confirms via PATCH on the latest run (Phase 6.2)', async () => {
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('tab', { name: /interviews/i }));

    // The job has replies and isn't marked → Pending column.
    expect(screen.getByText('Interview Board')).toBeInTheDocument();
    expect(screen.getByText('Did you secure an interview?')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /yes, i did/i }));

    await waitFor(() => {
      expect(apiFetch).toHaveBeenCalledWith(
        '/api/activity/1',
        expect.objectContaining({
          method: 'PATCH',
          body: { markedAsInterview: true },
        }),
      );
    });
  });
});
