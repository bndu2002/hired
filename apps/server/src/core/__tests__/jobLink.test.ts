import { describe, expect, it } from 'vitest';
import { normalizeJobLink } from '../jobLink.js';

describe('normalizeJobLink', () => {
  it('Lever apply URL → posting URL (the live Tandems case, Dec 20 2026)', () => {
    expect(
      normalizeJobLink(
        'https://jobs.lever.co/tandems/c12742d8-053d-4735-b7bd-7d6a5c7dfb80/apply?lever-source=LinkedIn',
      ),
    ).toBe(
      'https://jobs.lever.co/tandems/c12742d8-053d-4735-b7bd-7d6a5c7dfb80',
    );
  });

  it('Lever posting URL without /apply only loses the tracking query', () => {
    expect(
      normalizeJobLink('https://jobs.lever.co/acme/some-id?lever-source=LinkedIn'),
    ).toBe('https://jobs.lever.co/acme/some-id');
  });

  it('Lever EU host is treated the same', () => {
    expect(
      normalizeJobLink('https://jobs.eu.lever.co/acme/some-id/apply'),
    ).toBe('https://jobs.eu.lever.co/acme/some-id');
  });

  it('LinkedIn job page loses its tracking query', () => {
    expect(
      normalizeJobLink(
        'https://www.linkedin.com/jobs/view/4501798966?refId=abc&trackingId=xyz',
      ),
    ).toBe('https://www.linkedin.com/jobs/view/4501798966');
  });

  it('LinkedIn non-job URL keeps its query', () => {
    const url = 'https://www.linkedin.com/in/someone?originalSubdomain=in';
    expect(normalizeJobLink(url)).toBe(url);
  });

  it('generic host: utm_* and gh_src stripped, meaningful params kept', () => {
    expect(
      normalizeJobLink(
        'https://boards.greenhouse.io/acme/jobs/123?gh_src=abc&utm_source=li&token=keep',
      ),
    ).toBe('https://boards.greenhouse.io/acme/jobs/123?token=keep');
  });

  it('clean URL passes through byte-for-byte', () => {
    const url = 'https://careers.example.com/openings/42';
    expect(normalizeJobLink(url)).toBe(url);
  });

  it('unparseable input is returned unchanged (fail-open)', () => {
    expect(normalizeJobLink('not a url')).toBe('not a url');
    expect(normalizeJobLink('')).toBe('');
  });
});
