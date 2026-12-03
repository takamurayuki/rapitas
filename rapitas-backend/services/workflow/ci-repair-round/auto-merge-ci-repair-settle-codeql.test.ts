/**
 * Task 1754 end to end — a CI-repair round opened by the aggregate `CodeQL`
 * check (the shape of task 1684) stays open through the real AutoMergeWatcher
 * tick until that check is green. Uses the fakes of the test-support module:
 * no GitHub, no running backend. Run this file on its own (mock.module).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  A,
  add,
  causes,
  h,
  mergePullRequest,
  resetHarness,
  settle,
  tick,
} from './auto-merge-ci-repair-settle.test-support';

const ANALYSIS = 'CodeQL Analysis (javascript)';

const repair = (failedChecks: string[]) =>
  add('ci_repair', 'plan_approved', { attempt: 1, headSha: A, failedChecks });

function reportAggregate(bucket: string | null): void {
  h.required = ['CI', ANALYSIS];
  h.checks = [
    { name: 'CI', bucket: 'pass' },
    { name: ANALYSIS, bucket: 'pass' },
    ...(bucket ? [{ name: 'CodeQL', bucket }] : []),
  ];
}

const refusals = () => h.logs.map((l) => JSON.parse(l.metadata).reason as string);

function expectStillOpen(): void {
  expect(causes()).not.toContain('ci_repair_settled');
  expect(causes()).not.toContain('auto_merge_exhausted');
  expect(h.items[0].status).toBe('queued');
  expect(h.task.workflowStatus).toBe('plan_approved');
  expect(mergePullRequest).not.toHaveBeenCalled();
}

beforeEach(() => {
  resetHarness();
  h.rows.pop(); // the harness's repair row carries no failedChecks
});

describe('CI-repair round opened by CodeQL', () => {
  test('W1 analyses pass, aggregate red → not closed and not exhausted, on every pass', async () => {
    repair(['CodeQL']);
    reportAggregate('fail');
    await tick();
    settle.__resetSettleCooldowns();
    await tick();
    expectStillOpen();
    expect(refusals()).toEqual(['codeql_not_green']);
  });

  test('W2 aggregate not reported yet → stays open', async () => {
    repair(['CodeQL']);
    reportAggregate(null);
    await tick();
    expectStillOpen();
    expect(refusals()).toEqual(['codeql_missing']);
  });

  test('W3 aggregate pending → stays open', async () => {
    repair(['CodeQL']);
    reportAggregate('pending');
    await tick();
    expectStillOpen();
    expect(refusals()).toEqual(['codeql_not_green']);
  });

  test('W4 aggregate green → closed and merged', async () => {
    repair(['CodeQL']);
    reportAggregate('pass');
    await tick();
    expect(causes()).toContain('ci_repair_settled');
    expect(causes()).not.toContain('auto_merge_exhausted');
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  test('W5 only an older repair named CodeQL → the newest one decides, closed', async () => {
    repair(['CodeQL']);
    repair(['CI']);
    reportAggregate(null);
    await tick();
    expect(causes()).toContain('ci_repair_settled');
  });
});

describe('latestFailedChecks', () => {
  // Imported after the harness has installed its mocks (round-state loads prisma).
  const load = async () => (await import('./round-state')).latestFailedChecks;
  const row = (metadata: string | null, ms = 1, id?: number, cause = 'ci_repair') => ({
    id,
    cause,
    createdAt: new Date(ms),
    metadata,
  });
  const meta = (failedChecks: unknown) => JSON.stringify({ failedChecks });

  test('reads the newest ci_repair row and keeps only strings', async () => {
    const read = await load();
    const rows = [
      row(meta(['Old']), 1),
      row(meta(['CodeQL', 3, null]), 2),
      row(meta(['Other']), 3, undefined, 'verify_repair'),
    ];
    expect(read(rows)).toEqual(['CodeQL']);
  });

  test('in the same instant the larger id is the newer record', async () => {
    const read = await load();
    expect(read([row(meta(['Old']), 1, 1), row(meta(['CodeQL']), 1, 2)])).toEqual(['CodeQL']);
  });

  test('no row, broken or non-array metadata → empty', async () => {
    const read = await load();
    expect(read([])).toEqual([]);
    expect(read([row(null)])).toEqual([]);
    expect(read([row('{broken')])).toEqual([]);
    expect(read([row('null')])).toEqual([]);
    expect(read([row(meta('CodeQL'))])).toEqual([]);
  });
});
