/**
 * self-check-handler.test
 *
 * Input validation of POST /workflow/tasks/:taskId/self-check (task 1583):
 * `fixed` is refused, reasons need substance, tests must exist as test files,
 * and a correct body answers `ready:true` and is stored with its decision.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { handleSelfCheck, parseSelfCheckBody } = await import('./self-check-handler');
import type { SelfCheckDeps } from '../../../../services/workflow/self-check';
import { buildScenarioRows } from '../../../../services/agents/verification/review-criteria';

const CRITERIA = ['a criterion'];
const ROWS = buildScenarioRows(CRITERIA);
let wt = '';

beforeAll(() => {
  wt = mkdtempSync(join(tmpdir(), 'self-check-'));
  mkdirSync(join(wt, 'src'), { recursive: true });
  writeFileSync(join(wt, 'src/a.test.ts'), '');
  writeFileSync(join(wt, 'src/a.ts'), '');
});
afterAll(() => rmSync(wt, { recursive: true, force: true }));

function deps(): SelfCheckDeps {
  return {
    readTask: async () => ({
      title: 't',
      workflowStatus: 'in_progress',
      acceptanceCriteria: JSON.stringify(CRITERIA),
      description: null,
    }),
    findWorktree: async () => wt,
    latestJob: async () => ({
      runId: 'r1',
      status: 'completed',
      ok: true,
      unverifiable: false,
      fingerprintAtFinish: 'fp',
      selfReview: {
        status: 'ok',
        model: 'm',
        scenarioRows: ROWS,
        findings: [
          {
            key: 'boundary|AC1|src/a.ts',
            perspective: 'boundary',
            scenarioId: 'AC1-boundary',
            severity: 'major',
            criterion: '受入基準1',
            summary: 's',
            evidence: 'src/a.ts:1',
            paths: ['src/a.ts'],
          },
        ],
      },
    }),
    loadRecord: async () => null,
    currentFingerprint: async () => 'fp',
    causesNewestFirst: async () => [],
    entryStatus: async () => 'plan_approved',
    casStatus: async () => true,
    writeQuestion: async () => {},
    recordTransition: async () => {},
    latestExecutionId: async () => null,
    resumeRunner: async () => {},
  };
}

const ctx = (body: unknown, taskId = '9') => ({
  params: { taskId },
  body,
  set: {} as { status?: number },
});
const goodRows = ROWS.map((r) => ({ id: r.id, tests: ['src/a.test.ts'] }));
const goodDismissal = {
  key: 'boundary|AC1|src/a.ts',
  reason: 'empty input is rejected at the route',
};

describe('parseSelfCheckBody', () => {
  test.each([
    [{}, 'runId'],
    [{ runId: 'r', rows: 'x' }, 'rows'],
    [{ runId: 'r', rows: [{ id: '' }] }, 'id'],
    [{ runId: 'r', rows: [{ id: 'AC1-main', notApplicable: 'short' }] }, 'notApplicable'],
    [{ runId: 'r', rows: [], dismissals: [{ key: 'k', reason: 'too short' }] }, 'reason'],
    [{ runId: 'r', rows: [], dismissals: [{ key: 'k', fixed: true }] }, 'fixed'],
    [
      {
        runId: 'r',
        rows: [],
        dismissals: [{ key: 'k', status: 'fixed', reason: 'it was fixed now' }],
      },
      'fixed',
    ],
  ] as const)('%j → 400 naming %s', (body, word) => {
    const r = parseSelfCheckBody(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(word);
  });

  test('a 10-character reason is the boundary that is accepted', () => {
    expect(
      parseSelfCheckBody({ runId: 'r', rows: [], dismissals: [{ key: 'k', reason: '1234567890' }] })
        .ok,
    ).toBe(true);
    expect(
      parseSelfCheckBody({ runId: 'r', rows: [], dismissals: [{ key: 'k', reason: '123456789' }] })
        .ok,
    ).toBe(false);
  });
});

describe('handleSelfCheck', () => {
  test('correct body → ready:true, stored with its decision', async () => {
    const saved: unknown[] = [];
    const c = ctx({ runId: 'r1', rows: goodRows, dismissals: [goodDismissal] });
    const res = await handleSelfCheck(c, deps(), async (...a) => {
      saved.push(a);
    });
    expect(res).toMatchObject({ success: true, ready: true, blockers: [] });
    expect(saved).toHaveLength(1);
    expect((saved[0] as unknown[])[2]).toMatchObject({ ready: true });
  });

  test('an undismissed finding → ready:false with unprocessed_findings', async () => {
    const res = await handleSelfCheck(ctx({ runId: 'r1', rows: goodRows }), deps(), async () => {});
    expect(res).toMatchObject({ success: true, ready: false });
    expect(JSON.stringify(res)).toContain('unprocessed_findings');
  });

  test('a test path that does not exist → 400', async () => {
    const c = ctx({ runId: 'r1', rows: [{ id: 'AC1-main', tests: ['src/missing.test.ts'] }] });
    const res = await handleSelfCheck(c, deps(), async () => {});
    expect(c.set.status).toBe(400);
    expect(res).toMatchObject({ invalidTests: ['src/missing.test.ts'] });
  });

  test('a path that exists but is not a test file → 400', async () => {
    const c = ctx({ runId: 'r1', rows: [{ id: 'AC1-main', tests: ['src/a.ts'] }] });
    await handleSelfCheck(c, deps(), async () => {});
    expect(c.set.status).toBe(400);
  });

  test('a path escaping the worktree → 400', async () => {
    const c = ctx({ runId: 'r1', rows: [{ id: 'AC1-main', tests: ['../x.test.ts'] }] });
    await handleSelfCheck(c, deps(), async () => {});
    expect(c.set.status).toBe(400);
  });

  test('invalid task id → 400; no worktree → 404', async () => {
    const bad = ctx({ runId: 'r1', rows: [] }, 'abc');
    await handleSelfCheck(bad, deps(), async () => {});
    expect(bad.set.status).toBe(400);
    const noWt = ctx({ runId: 'r1', rows: [] });
    await handleSelfCheck(noWt, { ...deps(), findWorktree: async () => null }, async () => {});
    expect(noWt.set.status).toBe(404);
  });

  test('a storage failure → 500, not a silent ready', async () => {
    const c = ctx({ runId: 'r1', rows: goodRows, dismissals: [goodDismissal] });
    const res = await handleSelfCheck(c, deps(), async () => {
      throw new Error('db');
    });
    expect(c.set.status).toBe(500);
    expect(res).toMatchObject({ success: false });
  });
});
