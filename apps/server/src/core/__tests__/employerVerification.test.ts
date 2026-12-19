import { describe, expect, it } from 'vitest';
import {
  checkEmployer,
  companiesMatch,
  normalizeCompanyName,
  parseCurrentEmployers,
} from '../employerVerification.js';

// Verbatim shape of the MCP server's experience-section text, captured live
// Dec 19 2026 (Prafull Sakpal). Entries: title / "Company · Type" /
// "dates · duration" / location / description / skills.
const PRAFULL_EXPERIENCE = [
  'Experience',
  '',
  'Frontend Developer',
  '',
  'Intelliveer · Full-time',
  '',
  'Dec 2025 - Present · 1 yr 1 mo',
  '',
  'Remote',
  '',
  ' Angular, Front-End Development and +1 skill',
  '',
  'Senior Software Developer',
  '',
  'i2e Consulting · Full-time',
  '',
  'Sep 2022 - Sep 2025 · 3 yrs 1 mo',
  '',
  'Mumbai, Maharashtra, India · Remote',
].join('\n');

describe('normalizeCompanyName', () => {
  it('lowercases, strips punctuation, collapses spaces', () => {
    expect(normalizeCompanyName('  Freedom  Property-Investors ')).toBe(
      'freedom property investors',
    );
  });

  it('strips trailing legal forms only', () => {
    expect(normalizeCompanyName('Intelliveer Pvt Ltd')).toBe('intelliveer');
    expect(normalizeCompanyName('Acme, Inc.')).toBe('acme');
  });

  it('KEEPS distinctive words — "Lab" is the distinction (Sathya incident)', () => {
    expect(normalizeCompanyName('Andersen Lab')).toBe('andersen lab');
    expect(normalizeCompanyName('Andersen Labs')).toBe('andersen labs');
  });

  it('never strips the only token', () => {
    expect(normalizeCompanyName('Co')).toBe('co');
  });
});

describe('companiesMatch', () => {
  it('matches across legal-form and punctuation noise', () => {
    expect(companiesMatch('Intelliveer Pvt. Ltd.', 'intelliveer')).toBe(true);
  });

  it('REJECTS the Sathya case: Andersen Lab is not Andersen', () => {
    expect(companiesMatch('Andersen Lab', 'Andersen')).toBe(false);
    expect(companiesMatch('Andersen', 'Andersen Lab')).toBe(false);
  });

  it('rejects empty-after-normalization', () => {
    expect(companiesMatch('   ', '   ')).toBe(false);
  });
});

describe('parseCurrentEmployers', () => {
  it('finds the current employer from the live fixture', () => {
    expect(parseCurrentEmployers(PRAFULL_EXPERIENCE)).toEqual(['Intelliveer']);
  });

  it('past-only experience yields nothing', () => {
    const pastOnly = [
      'Experience',
      'Senior Software Developer',
      'i2e Consulting · Full-time',
      'Sep 2022 - Sep 2025 · 3 yrs 1 mo',
    ].join('\n');
    expect(parseCurrentEmployers(pastOnly)).toEqual([]);
  });

  it('collects multiple current roles', () => {
    const dual = [
      'Experience',
      'Founder',
      'Side Studio · Self-employed',
      'Jan 2024 - Present · 2 yrs',
      'Engineer',
      'BigCo · Full-time',
      'Mar 2023 - Present · 2 yrs 10 mos',
    ].join('\n');
    expect(parseCurrentEmployers(dual)).toEqual(['Side Studio', 'BigCo']);
  });

  it('tolerates the mojibake interpunct (Â·) seen through cp1252 pipes', () => {
    const mojibake = PRAFULL_EXPERIENCE.replace(/·/g, 'Â·');
    expect(parseCurrentEmployers(mojibake)).toEqual(['Intelliveer']);
  });
});

describe('checkEmployer', () => {
  it('verified when a current employer matches the job company', () => {
    expect(checkEmployer(PRAFULL_EXPERIENCE, 'Intelliveer')).toEqual({
      verdict: 'verified',
      profileCompany: 'Intelliveer',
    });
  });

  it('mismatch carries what the profile actually says', () => {
    const result = checkEmployer(PRAFULL_EXPERIENCE, 'Andersen');
    expect(result).toEqual({
      verdict: 'mismatch',
      profileCompany: 'Intelliveer',
      allCurrent: ['Intelliveer'],
    });
  });

  it('unverifiable when nothing parses — never a mismatch', () => {
    const result = checkEmployer('Experience\n(nothing useful)', 'Andersen');
    expect(result.verdict).toBe('unverifiable');
  });
});
