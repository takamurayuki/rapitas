/**
 * self-check-handler.test
 *
 * Input validation of POST /workflow/tasks/:taskId/self-check (task 1583):
 * `fixed` is refused, reasons need substance, tests must exist as test files,
 * and a correct body answers `ready:true` and is stored with its decision.
 * The panel cases (task 1634) send a real `runSelfReviewForJob` outcome through
 * the handler: one model run per task, carry-over and failed bundling.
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
import { getAggregatorModel } from '../../../../services/workflow/self-check/self-review-panel';
import {
  runSelfReviewForJob,
  type PanelOnceDeps,
} from '../../../../services/workflow/self-check/self-review-once';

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

describe('handleSelfCheck with the once-per-task panel', () => {
  const FILE = 'src/b.ts';
  let panelWt = '';
  beforeAll(() => {
    panelWt = mkdtempSync(join(tmpdir(), 'self-check-panel-'));
    mkdirSync(join(panelWt, 'src'), { recursive: true });
    writeFileSync(join(panelWt, 'src/a.test.ts'), '');
  });
  afterAll(() => rmSync(panelWt, { recursive: true, force: true }));

  function panel(taskId: number, over: Partial<PanelOnceDeps> = {}) {
    writeFileSync(join(panelWt, FILE), 'one\ntwo\n');
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const calls: string[] = [];
    const reply = JSON.stringify({
      summary: 'x',
      perspective: 'ordering',
      severity: 'major',
      file: FILE,
      line: 2,
    });
    const panelDeps: Partial<PanelOnceDeps> = {
      latest: async (type) => events.findLast((e) => e.type === type)?.payload ?? null,
      append: async (type, _id, payload) => {
        events.push({ type, payload });
      },
      loadDiff: async () => '2|+two',
      isOff: async () => false,
      callModel: async (model) => {
        calls.push(model);
        return model === getAggregatorModel()
          ? `{"findings":[{"sources":["c1"],"file":"${FILE}","line":2,"severity":"major"}]}`
          : `{"findings":[${reply}]}`;
      },
      ...over,
    };
    /** One verification run followed by POST /self-check without dismissals. */
    const check = async () => {
      const selfReview = await runSelfReviewForJob(
        taskId,
        panelWt,
        // NOTE: A plan with no declared files keeps past-viewpoint lookups off the real DB.
        { acceptanceCriteria: CRITERIA, taskText: 'T', planContent: '# plan' },
        panelDeps,
      );
      const base = deps();
      const res = await handleSelfCheck(
        ctx({ runId: 'r1', rows: goodRows }, String(taskId)),
        {
          ...base,
          findWorktree: async () => panelWt,
          latestJob: async () => ({ ...(await base.latestJob(taskId))!, selfReview }),
        },
        async () => {},
      );
      return { selfReview, res: res as { ready: boolean; blockers: unknown; notes: unknown } };
    };
    const of = (type: string) => events.filter((e) => e.type === type);
    return { check, calls, events, of, panelDeps };
  }

  test('a second run calls no model and holds on the same finding', async () => {
    const h = panel(101);
    const first = await h.check();
    const second = await h.check();
    const key = first.selfReview.findings[0]!.key;
    expect(h.calls).toHaveLength(5);
    expect(second.res.ready).toBe(false);
    expect(JSON.stringify(second.res.blockers)).toContain('unprocessed_findings');
    expect(JSON.stringify(second.res.blockers)).toContain(key);
  });

  test.each([
    [102, 'off', 'isOff', async () => true],
    [103, 'no_diff', 'loadDiff', async () => ''],
  ] as const)('task %i: %s does not consume the one run', async (taskId, status, dep, stub) => {
    const h = panel(taskId);
    const normal = h.panelDeps[dep];
    Object.assign(h.panelDeps, { [dep]: stub });
    expect((await h.check()).selfReview.status).toBe(status);
    expect(h.calls).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    Object.assign(h.panelDeps, { [dep]: normal });
    expect((await h.check()).selfReview.status).toBe('ok');
    expect(h.calls).toHaveLength(5);
  });

  test('a failed bundling hands out no finding and records the status', async () => {
    const h = panel(104);
    const call = h.panelDeps.callModel!;
    h.panelDeps.callModel = async (...args) =>
      args[0] === getAggregatorModel() ? 'no json' : call(...args);
    const { selfReview, res } = await h.check();
    expect(selfReview.findings).toEqual([]);
    expect(h.of('self_review_panel_finished')[0]!.payload).toMatchObject({
      status: 'aggregation_failed',
      findings: [],
    });
    expect(JSON.stringify(res.notes)).toContain('aggregation_failed');
  });

  test('an unchanged file keeps the finding open; a changed one resolves it', async () => {
    const h = panel(105);
    const key = (await h.check()).selfReview.findings[0]!.key;
    expect((await h.check()).res.ready).toBe(false);
    expect(h.of('self_review_panel_resolution')).toHaveLength(0);
    writeFileSync(join(panelWt, FILE), 'one\ntwo fixed\n');
    expect((await h.check()).res.ready).toBe(true);
    expect(h.of('self_review_panel_resolution')[0]!.payload).toMatchObject({ resolvedKeys: [key] });
  });
});
