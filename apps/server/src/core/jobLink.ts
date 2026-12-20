/**
 * Job-link normalization for outbound messages (Dec 20 2026).
 *
 * Jobs captured at application time store the URL the application went
 * through — often an ATS *apply form* with tracking baggage, e.g.
 *   https://jobs.lever.co/tandems/<uuid>/apply?lever-source=LinkedIn
 *
 * A referral contact clicking that lands on an application form (not the
 * job description) and sees a tracking tag. Before a link goes into a DM,
 * follow-up or email, normalize it to the posting page:
 *
 *   - Lever (jobs.lever.co / jobs.eu.lever.co): drop a trailing `/apply`
 *     segment and the whole query — the posting URL needs neither.
 *   - LinkedIn job pages: drop the whole query (refId/trackingId noise).
 *   - Everywhere: drop known tracking params (utm_*, lever-source,
 *     gh_src) while keeping any other query untouched.
 *
 * Deliberately conservative: anything unparseable or unknown passes
 * through byte-for-byte. The stored job_url is never rewritten (D3 —
 * capture stays what it was); only the rendered message changes.
 */

const TRACKING_PARAMS = new Set(['lever-source', 'gh_src']);

function isLeverHost(host: string): boolean {
  return host === 'jobs.lever.co' || host === 'jobs.eu.lever.co';
}

function isLinkedInJobPage(host: string, pathname: string): boolean {
  return (
    (host === 'linkedin.com' || host.endsWith('.linkedin.com')) &&
    pathname.includes('/jobs/')
  );
}

/** Normalize a job URL for outbound messages. Fail-open: unknown or
 *  unparseable input is returned unchanged. */
export function normalizeJobLink(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  const host = url.hostname.toLowerCase();

  if (isLeverHost(host)) {
    // Posting URL is /{org}/{uuid}; "/apply" (and anything after) is the
    // form. Query on Lever is only ever source tracking.
    url.pathname = url.pathname.replace(/\/apply(\/.*)?\/?$/, '');
    url.search = '';
    return url.toString();
  }

  if (isLinkedInJobPage(host, url.pathname)) {
    url.search = '';
    return url.toString();
  }

  // Generic: strip tracking params only, keep the rest of the query.
  let changed = false;
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(key) || key.toLowerCase().startsWith('utm_')) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  return changed ? url.toString() : raw;
}
