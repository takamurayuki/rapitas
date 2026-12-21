/**
 * verifier-reuse-table-section
 *
 * Pins when the verifier's first instruction carries the table of checks the
 * self-verification already passed (and the ban on re-running them), and when
 * it does not: failed / undecidable checks, a job whose code changed afterwards,
 * and checks the acceptance criteria name themselves.
 */
import { expect, mock, test } from 'bun:test';
import type { ReuseJob } from './verifier-reuse-table-section';

let stored: unknown = null;
let lookupFails = false;
mock.module('./verification-job-store', () => ({
  getJobByRunId: async () => {
    if (lookupFails) throw new Error('events down');
    return stored;
  },
}));

const { buildReuseSection, jobReuseTableSection } = await import('./verifier-reuse-table-section');

const passingChecks = [
  { name: 'lint', ran: true, ok: true, errorCount: 0 },
  { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42, failedCount: 0 },
] as ReuseJob['checks'];

const job = (over: Partial<ReuseJob> = {}): ReuseJob => ({
  runId: 'run-abc',
  status: 'completed',
  checks: passingChecks,
  ...over,
});

const rowOf = (out: string, name: string) =>
  out.split('\n').find((l) => l.startsWith(`| ${name} |`)) ?? '';
const NAMED_JA = /完了条件.*名指し/;
const NAMED_EN = /named by the acceptance/i;

test('場面1: 通った検査の名前・件数・runId の表と、走らせ直さない指示が入る', () => {
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job(), [], language);
    expect(out).toContain('| lint |');
    expect(out).toContain('| typecheck |');
    expect(out).toContain('| test | passed 42 | run-abc |');
    expect(out).toContain('0 errors');
    expect(out).toMatch(language === 'ja' ? /走らせ直さ/ : /do not re-run/i);
    expect(out).toMatch(/verify\.md/);
    expect(out).toContain('`run-abc`');
  }
});

test('場面3: adds no table when the run is unverifiable', () => {
  for (const language of ['ja', 'en'] as const) {
    expect(buildReuseSection(job({ unverifiable: true }), [], language)).toBe('');
  }
});

test('adds no table for a job that did not complete', () => {
  for (const status of ['failed', 'running', 'interrupted'] as const) {
    expect(buildReuseSection(job({ status }), [], 'en')).toBe('');
  }
});

test('returns empty when no check passed', () => {
  expect(buildReuseSection(job({ checks: [] }), [], 'en')).toBe('');
  expect(buildReuseSection(job({ checks: undefined }), [], 'en')).toBe('');
  const failing = [{ name: 'lint', ran: true, ok: false, errorCount: 3 }] as ReuseJob['checks'];
  expect(buildReuseSection(job({ checks: failing }), [], 'en')).toBe('');
});

test('場面2: does not mark a failed check as passed', () => {
  const checks = [
    { name: 'lint', ran: true, ok: false, errorCount: 2 },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  ] as ReuseJob['checks'];
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job({ checks }), [], language);
    expect(rowOf(out, 'lint')).toBe('');
    expect(rowOf(out, 'typecheck')).not.toBe('');
    expect(out).toMatch(
      language === 'ja' ? /lint.*自分で走らせ/ : /lint[\s\S]*run [^\n]*yourself/i,
    );
  }
});

test('leaves out indeterminate and not-executed checks', () => {
  const checks = [
    { name: 'lint', ran: true, ok: true, errorCount: 0, indeterminate: true },
    { name: 'format', ran: true, ok: true, errorCount: 0, notExecuted: true },
    { name: 'docs-drift', ran: true, ok: true, errorCount: 0, noMeans: true },
    { name: 'file-size', ran: true, ok: true, errorCount: 0, unverifiable: true },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  ] as ReuseJob['checks'];
  const out = buildReuseSection(job({ checks }), [], 'en');
  expect(rowOf(out, 'typecheck')).not.toBe('');
  for (const name of ['lint', 'format', 'docs-drift', 'file-size']) {
    expect(rowOf(out, name)).toBe('');
  }
});

test('leaves out advisory checks', () => {
  const checks = [
    { name: 'scope', ran: true, ok: true, errorCount: 0 },
    { name: 'acceptance', ran: true, ok: true, errorCount: 0 },
    { name: 'secret', ran: true, ok: true, errorCount: 0, advisory: true },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
  ] as ReuseJob['checks'];
  const out = buildReuseSection(job({ checks }), [], 'en');
  expect(rowOf(out, 'lint')).not.toBe('');
  for (const name of ['scope', 'acceptance', 'secret']) {
    expect(rowOf(out, name)).toBe('');
  }
});

test('場面4: keeps a named check in the table with a note and no ban', () => {
  const criteria = ['`bun test --isolate foo.test.ts` が通る'];
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job(), criteria, language);
    expect(rowOf(out, 'test')).toContain('passed 42');
    expect(rowOf(out, 'test')).toMatch(language === 'ja' ? NAMED_JA : NAMED_EN);
    expect(rowOf(out, 'lint')).not.toMatch(language === 'ja' ? NAMED_JA : NAMED_EN);
  }
});

test('場面4: no ban at all when every passed check is named', () => {
  const checks = [
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 3 },
  ] as ReuseJob['checks'];
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job({ checks }), ['vitest を走らせる'], language);
    expect(rowOf(out, 'test')).not.toBe('');
    expect(out).not.toMatch(/do not re-run|走らせ直さ(ず|ない)/i);
  }
});

test('tells the verifier to run a command self-verification lacks', () => {
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job(), ['`pnpm build` が成功する'], language);
    expect(out).toContain('pnpm build');
    expect(out).toMatch(language === 'ja' ? /検証役が走らせる/ : /you run/i);
  }
});

test('ja and en judge the same rows', () => {
  const checks = [
    { name: 'lint', ran: true, ok: false, errorCount: 1 },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 5 },
    { name: 'format', ran: true, ok: true, errorCount: 0, indeterminate: true },
  ] as ReuseJob['checks'];
  const rows = (s: string) =>
    s
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.includes('---'))
      .map((l) => l.split('|')[1]?.trim())
      .slice(1);
  const ja = buildReuseSection(job({ checks }), ['`vitest`'], 'ja');
  const en = buildReuseSection(job({ checks }), ['`vitest`'], 'en');
  expect(rows(ja)).toEqual(rows(en));
  expect(rows(en)).toEqual(['typecheck', 'test']);
});

test('matches named checks case and width insensitively', () => {
  const out = buildReuseSection(job(), ['ＥＳＬｉｎｔ を実行する'], 'en');
  expect(rowOf(out, 'lint')).toMatch(NAMED_EN);
});

test('falls back to the error count when no pass count exists', () => {
  expect(rowOf(buildReuseSection(job(), [], 'en'), 'lint')).toContain('0 errors');
});

test('returns empty when the job record is missing or unreadable', async () => {
  stored = null;
  lookupFails = false;
  expect(await jobReuseTableSection(1, 'run-abc', [], 'en')).toBe('');
  stored = job();
  lookupFails = true;
  expect(await jobReuseTableSection(1, 'run-abc', [], 'en')).toBe('');
  lookupFails = false;
  expect(await jobReuseTableSection(1, 'run-abc', [], 'en')).toContain('| test |');
});

test('lists a check name once, and never as passed when another row of it failed', () => {
  const checks = [
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 4 },
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 6 },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
    { name: 'lint', ran: true, ok: false, errorCount: 2 },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  ] as ReuseJob['checks'];
  const out = buildReuseSection(job({ checks }), [], 'en');
  expect(out.split('\n').filter((l) => l.startsWith('| test |'))).toHaveLength(1);
  expect(rowOf(out, 'lint')).toBe('');
  expect(out).toMatch(/not confirmed as passed \(lint\)/);
});

test('does not cite a test check that passed zero tests', () => {
  const checks = [
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 0 },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
  ] as ReuseJob['checks'];
  const out = buildReuseSection(job({ checks }), [], 'en');
  expect(rowOf(out, 'test')).toBe('');
  expect(rowOf(out, 'lint')).not.toBe('');
});
