import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Sidebar, NAV_ITEMS } from '../Sidebar.js';

// The provider-credits card (Phase 6.4) fetches through apiFetch; keep the
// smoke test hermetic.
vi.mock('../../api/client.js', () => ({
  apiFetch: vi.fn(async () => ({ providers: [], cachedAt: '' })),
  ApiError: class ApiError extends Error {},
}));

/**
 * Phase 1.5 smoke test — proves the test harness (vitest + jsdom +
 * testing-library + jest-dom + react-router) is wired correctly. More
 * meaningful component tests arrive with the features themselves.
 */
describe('Sidebar', () => {
  it('renders the brand and every top-level nav item', () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <Sidebar />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText('Hired')).toBeInTheDocument();
    for (const item of NAV_ITEMS) {
      expect(
        screen.getByRole('link', { name: new RegExp(item.label, 'i') }),
      ).toHaveAttribute('href', item.path);
    }
  });
});
