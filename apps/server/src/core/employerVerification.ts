/**
 * Employer verification (Dec 19 2026, the Sathya incident).
 *
 * Discovery finds contacts via LLM web search, which matches company names
 * fuzzily: a job at "Andersen" produced a contact working at "Andersen Lab",
 * and the auto-drafted DM confidently asked him for a referral to a company
 * he does not work at. The recipient corrected us; the damage is to the
 * user's name, not just a wasted send.
 *
 * The gate: before any message-bearing content is drafted, read the
 * contact's CURRENT employer from LinkedIn's own profile (experience
 * section) and require a normalized exact match with the job's company.
 * Web-search claims are never trusted for this; LinkedIn is the ground
 * truth.
 *
 * Matching is deliberately strict equality after normalization. Substring
 * or similarity matching is exactly what caused the incident ("Andersen"
 * ⊂ "Andersen Lab"). Only legal-form suffixes are stripped — distinctive
 * words like "Lab", "Labs", "Technologies" are kept, because they are the
 * distinction.
 */

// Legal-form tokens that may trail a company name without changing which
// company it is. Kept minimal on purpose.
const LEGAL_SUFFIXES = new Set([
  'pvt',
  'ltd',
  'limited',
  'inc',
  'incorporated',
  'llc',
  'llp',
  'plc',
  'corp',
  'corporation',
  'co',
  'gmbh',
  'private',
]);

/** Lowercase, strip punctuation, collapse spaces, drop trailing legal forms. */
export function normalizeCompanyName(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (last !== undefined && LEGAL_SUFFIXES.has(last)) tokens.pop();
    else break;
  }
  return tokens.join(' ');
}

/** Strict normalized equality — see module header for why not fuzzy. */
export function companiesMatch(a: string, b: string): boolean {
  const na = normalizeCompanyName(a);
  const nb = normalizeCompanyName(b);
  return na.length > 0 && na === nb;
}

/**
 * Parse the CURRENT employer(s) from the experience section's text as the
 * MCP server renders it (innerText of the details page):
 *
 *   Experience
 *   Frontend Developer
 *   Intelliveer · Full-time
 *   Dec 2025 - Present · 1 yr 1 mo
 *   ...
 *
 * A role is current when its dates line contains "Present". The employer
 * is the nearest preceding line of the form "Company · EmploymentType"
 * (the "·" separates the name from Full-time/Part-time/etc; a company
 * line without the separator is accepted as-is). People can hold several
 * current roles, so all current employers are returned, newest first.
 * Returns [] when nothing parses — callers treat that as "unverifiable",
 * never as a mismatch.
 */
export function parseCurrentEmployers(experienceText: string): string[] {
  const lines = experienceText
    .split('\n')
    .map((l) => l.replace(/Â·/g, '·').trim());
  const employers: string[] = [];
  const isDatesLine = (l: string): boolean =>
    /\bPresent\b/i.test(l) && /[-–—]/.test(l);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || !isDatesLine(line)) continue;
    // Walk up to the nearest non-empty line: that is the company line
    // (the title sits one block above it).
    for (let j = i - 1; j >= 0; j -= 1) {
      const candidate = lines[j];
      if (candidate === undefined || candidate === '') continue;
      const company = (candidate.split('·')[0] ?? '').trim();
      if (company && !employers.includes(company)) employers.push(company);
      break;
    }
  }
  return employers;
}

export type EmployerCheckResult =
  | { readonly verdict: 'verified'; readonly profileCompany: string }
  | {
      readonly verdict: 'mismatch';
      readonly profileCompany: string;
      readonly allCurrent: readonly string[];
    }
  | { readonly verdict: 'unverifiable'; readonly reason: string };

/** Compare the parsed current employers against the job's company. */
export function checkEmployer(
  experienceText: string,
  jobCompany: string,
): EmployerCheckResult {
  const current = parseCurrentEmployers(experienceText);
  if (current.length === 0) {
    return {
      verdict: 'unverifiable',
      reason: 'no current employer parsed from the experience section',
    };
  }
  const match = current.find((c) => companiesMatch(c, jobCompany));
  if (match) return { verdict: 'verified', profileCompany: match };
  const first = current[0];
  return {
    verdict: 'mismatch',
    profileCompany: first ?? '',
    allCurrent: current,
  };
}
