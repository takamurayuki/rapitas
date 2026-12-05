/**
 * verification-view.test
 *
 * "Could not judge" must never be counted as passed, and a job without checks
 * must not read as zero failures.
 */
import { describe, expect, test } from 'bun:test';
import { buildVerificationView } from './verification-view';
import type { VerificationJobRecord } from '../../verification-job-store';

const check = (over: Record<string, unknown>) => ({
  name: 'lint',
  ran: true,
  ok: true,
  errorCount: 0,
  details: '',
  ...over,
});

const job = (over: Partial<VerificationJobRecord>): VerificationJobRecord => ({
  runId: 'r1',
  taskId: 1,
  status: 'completed',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:01:00.000Z',
  ok: false,
  unverifiable: false,
  revision: 'aaa',
  worktreePath: '/home/u/wt',
  ...over,
});

const context = { currentHead: 'aaa', worktreePaths: [] as string[] };

describe('buildVerificationView', () => {
  test('一覧にも判定不能の理由を保持する', () => {
    const view = buildVerificationView(
      job({ checks: [check({ indeterminate: true }), check({ unverifiable: true })] as never }),
      context,
    );
    expect(view?.checks[0]).toMatchObject({ indeterminate: true, unverifiable: false });
    expect(view?.checks[1]).toMatchObject({ indeterminate: false, unverifiable: true });
    expect(view?.checkCounts).toEqual({ passed: 0, failed: 0, unknown: 2 });
  });

  test('counts passed, failed and undecidable checks separately', () => {
    const view = buildVerificationView(
      job({
        checks: [
          check({ name: 'test', ok: false, errorCount: 2, passedCount: 40 }),
          check({ name: 'lint', details: 'at /home/u/wt/src/a.ts' }),
          check({ name: 'typecheck', indeterminate: true }),
          check({ name: 'format', ran: false, ok: false, unverifiable: true }),
          check({ name: 'scope', ran: false }),
        ] as never,
        commands: [
          { command: 'bun test /home/u/wt/a.test.ts', cwd: '/home/u/wt', exitCode: 1 },
          { command: 'eslint .', cwd: '/home/u/wt', exitCode: 0 },
        ] as never,
      }),
      context,
    );

    expect(view?.checkCounts).toEqual({ passed: 1, failed: 1, unknown: 2 });
    expect(view?.testPassed).toBe(40);
    expect(view?.testFailed).toBe(2);
    expect(view?.tests).toEqual([{ command: 'bun test a.test.ts', exitCode: 1 }]);
    expect(view?.checks[1].details).toBe('at src/a.ts');
    expect(view?.stale).toBe(false);
    expect(JSON.stringify(view)).not.toContain('/home/u');
  });

  test('has no test counts when the test did not run, gave no count or was undecidable', () => {
    const run = (over: Record<string, unknown>) =>
      buildVerificationView(job({ checks: [check({ name: 'test', ...over })] as never }), context);

    expect(run({ ran: false })).toMatchObject({ testPassed: null, testFailed: null });
    expect(run({})).toMatchObject({ testPassed: null, testFailed: 0 });
    expect(run({ indeterminate: true })).toMatchObject({ testFailed: null });
  });

  test('marks a result from another revision stale, and null when HEAD is unknown', () => {
    expect(buildVerificationView(job({}), { ...context, currentHead: 'bbb' })?.stale).toBe(true);
    expect(buildVerificationView(job({}), { ...context, currentHead: null })?.stale).toBeNull();
    expect(buildVerificationView(job({ revision: null }), context)?.stale).toBeNull();
  });

  // Plan rules 1-6: a recorded content decides alone; without one, HEAD does.
  const recorded = { 'a.ts': 'h1' };
  const same = { changedPaths: ['a.ts'], hashes: { 'a.ts': 'h1' } };
  test.each([
    ['no record, same HEAD', null, 'aaa', same, false],
    ['no record, moved HEAD', undefined, 'bbb', same, true],
    ['record, unreadable current content', recorded, 'aaa', null, null],
    ['record, an added path', recorded, 'aaa', { ...same, changedPaths: ['a.ts', 'b.ts'] }, true],
    ['record, a changed value', recorded, 'aaa', { ...same, hashes: { 'a.ts': 'h2' } }, true],
    ['record, a value not read', recorded, 'aaa', { ...same, hashes: {} }, null],
    ['record, same content on a moved HEAD', recorded, 'bbb', same, false],
    ['record, same content and no HEAD', recorded, null, same, false],
    ['empty record, empty change list', {}, 'bbb', { changedPaths: [], hashes: {} }, false],
  ] as const)('freshness: %s', (_name, contentSnapshot, currentHead, currentContent, stale) => {
    const view = buildVerificationView(job({ contentSnapshot }), {
      ...context,
      currentHead,
      currentContent: currentContent as never,
    });
    expect(view?.stale).toBe(stale);
    expect(view).not.toHaveProperty('contentSnapshot');
  });

  test('reports running, interrupted, failed and unverifiable jobs without zero counts', () => {
    for (const status of ['running', 'interrupted', 'failed'] as const) {
      const view = buildVerificationView(job({ status, ok: undefined }), context);
      expect(view).toMatchObject({ status, ok: null, checkCounts: null, testFailed: null });
    }
    expect(buildVerificationView(job({ unverifiable: true }), context)).toMatchObject({
      unverifiable: true,
      checkCounts: null,
      checks: [],
      tests: [],
    });
  });

  test('returns null without a job', () => {
    expect(buildVerificationView(null, context)).toBeNull();
  });
});
