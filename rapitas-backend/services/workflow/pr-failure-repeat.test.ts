/**
 * pr-failure-repeat tests: when is a missing-PR failure "the same one again"
 * (task 1862: task 1654 re-ran the verifier three times for one reason).
 */
import { describe, expect, test } from 'bun:test';
import { EXPLICIT_RESUME_CAUSES } from './blocked-task-policy';
import { AWAITING_REQUIRED_MERGE_CAUSE } from './awaiting-ci';
import { publicationFailureMetadata } from './publish/publication-failure-metadata';
import { describeRepeat, prFailureKey, readPrFailureRepeat } from './pr-failure-repeat';

const PUSH = 'Command failed: git push -u origin feature/x';
const hook = (line: string) => ({ prError: PUSH, pushOutput: `[stdout]\n${line}` });
const A = hook('❌ Frontend typecheck failed');
const B = hook('❌ Backend typecheck failed');

type Row = [cause: string, metadata?: Record<string, unknown>];
const failed = (m: Record<string, unknown> = A): Row => ['verify_pr_not_created', m];
const light = (m: Record<string, unknown> = A): Row => ['verify_pr_retry_lightweight', m];

const read = (rows: Row[]) =>
  readPrFailureRepeat(
    {
      workflowTransition: {
        findMany: async (args: { where: { cause: { in: string[] } } }) =>
          rows
            .filter(([cause]) => args.where.cause.in.includes(cause))
            .map(([cause, metadata]) => ({
              cause,
              metadata: metadata ? JSON.stringify(metadata) : null,
            })),
      },
    },
    1654,
  );
const verdict = async (rows: Row[]) => (await read(rows)).verdict;

describe('prFailureKey', () => {
  test('a reasonless row never matches', async () => {
    expect(prFailureKey({})).toBeNull();
    expect(
      prFailureKey({ prError: '', error: '  ', reason: 'PRが作成されませんでした' }),
    ).toBeNull();
    expect(await verdict([failed({}), light({})])).toBe('none');
  });

  test('failure keys ignore timings and shas', () => {
    const first = hook('\u001b[31mError: typecheck failed in 12.5s at ac79aa49c\u001b[0m');
    const second = hook('Error: typecheck  failed in 9.1s at 52f2db564');

    expect(prFailureKey(first)).toBe(prFailureKey(second));
  });

  test('different hook errors differ', () => {
    expect(prFailureKey(A)).not.toBe(prFailureKey(B));
    expect(prFailureKey(hook('error TS6196: declared'))).not.toBe(
      prFailureKey(hook('error TS6133: declared')),
    );
  });

  test('CRLF output yields the same key', () => {
    const lf = hook('error: one\nfatal: two\nnoise');
    const crlf = hook('error: one\r\nfatal: two\r\nother noise\r\nerror: one');

    expect(prFailureKey(lf)).toBe(prFailureKey(crlf));
  });

  test('the rows of all writers for one failure share a key', () => {
    const facts = publicationFailureMetadata({
      autoPRResult: { success: false, error: PUSH, pushOutput: A.pushOutput },
    });
    const keys = [
      { commit: true, ...facts, reason: PUSH },
      { ...facts, reason: PUSH, source: 'workflow-cli-executor-verify-gate' },
      { reviewOverride: true, ...facts, reason: PUSH },
      { commit: true, ...facts },
    ].map((row) => prFailureKey(JSON.parse(JSON.stringify(row))));

    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toBeNull();
  });
});

describe('readPrFailureRepeat', () => {
  test('one failure alone is not a repeat', async () => {
    expect(await verdict([])).toBe('none');
    expect(await verdict([failed()])).toBe('none');
  });

  test('two writers of one attempt are not a repeat', async () => {
    expect(await verdict([failed(), failed()])).toBe('none');
  });

  test('a lightweight retry failing the same way is a repeat', async () => {
    expect(await verdict([failed(), light()])).toBe('repeated');
    expect(await verdict([failed(), light(B)])).toBe('none');
  });

  test('the same failure after a manual retry is a repeat', async () => {
    for (const resume of [...EXPLICIT_RESUME_CAUSES, 'blocked_auto_retry']) {
      expect(await verdict([failed(), [resume], failed()])).toBe('repeated');
    }
    expect(await verdict([failed(), ['task_retried'], failed(B)])).toBe('none');
  });

  test('a resume clears the repeat verdict', async () => {
    expect(await verdict([failed(), light(), ['task_retried']])).toBe('none');
  });

  test('a publication success resets the chain', async () => {
    for (const success of [
      'verify_passed',
      'verify_passed_awaiting_ci',
      'verify_no_change_confirmed',
      AWAITING_REQUIRED_MERGE_CAUSE,
    ]) {
      expect(await verdict([failed(), [success], ['task_retried'], failed()])).toBe('none');
    }
  });

  test('an unreadable history is unknown, not "no repeat"', async () => {
    const db = {
      workflowTransition: {
        findMany: async (): Promise<never> => {
          throw new Error('db down');
        },
      },
    };

    expect((await readPrFailureRepeat(db, 1)).verdict).toBe('unknown');
  });

  test('says whether a person was already told since the latest failure', async () => {
    const before = await read([['blocked_escalated'], failed(), light()]);
    const after = await read([failed(), light(), ['blocked_escalated']]);

    expect(before.escalatedSinceFailure).toBe(false);
    expect(after.escalatedSinceFailure).toBe(true);
  });
});

describe('describeRepeat', () => {
  test('names the hook line, capped at 200 characters', () => {
    const detail = describeRepeat(hook(`❌ ${'x'.repeat(400)}`));

    expect(detail).toContain('同じ理由で連続して失敗しました');
    expect(detail.length).toBeLessThan(260);
  });

  test('lists every conflicted file', () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ path: `src/f${i}.ts`, type: 'other' }));
    const detail = describeRepeat({
      reason: '競合を解消できませんでした',
      conflictRecord: {
        version: 1,
        baseBranch: 'develop',
        files,
        types: ['other'],
        nextEntry: 'resolve_conflicts_first',
      },
    });

    expect(detail).toContain('src/f0.ts');
    expect(detail).toContain('src/f39.ts');
  });
});
