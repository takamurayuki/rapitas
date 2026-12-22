/**
 * self-check-apply.test
 *
 * The hold before the verifier (task 1583, acceptance criterion 1): a
 * self-check that is not ready sends the task back to the implementer entry,
 * twice in a row at most, then to a question; a lost CAS or the implementer's
 * own question never starts the verifier. Collaborators are injected.
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const findManyTransitions = mock(async (): Promise<{ cause: string; metadata: string }[]> => []);
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: { findMany: findManyTransitions },
  },
}));

const { applySelfCheckHandoff } = await import('./self-check-apply');
const { buildSelfCheckHoldSection, renderHoldSection } = await import('./self-check-record');
import type { SelfCheckDeps } from './self-check-apply';
import type { RecordTransitionInput } from '../transition-recorder';
import { buildScenarioRows } from '../../agents/verification/review-criteria';

const CRITERIA = ['照会に失敗したら撤退する'];
const ROWS = buildScenarioRows(CRITERIA);

function harness(
  over: Partial<SelfCheckDeps> = {},
  state: { status: string; causes?: string[] } = { status: 'in_progress' },
) {
  const log = {
    cas: [] as { from: string; to: string }[],
    transitions: [] as RecordTransitionInput[],
    questions: [] as string[],
    resumes: [] as { workflowStatus: string }[],
    order: [] as string[],
  };
  let status = state.status;
  const deps: SelfCheckDeps = {
    readTask: async () => ({
      title: 'T',
      workflowStatus: status,
      acceptanceCriteria: JSON.stringify(CRITERIA),
      description: null,
    }),
    findWorktree: async () => '/wt',
    latestJob: async () => ({
      runId: 'r1',
      status: 'completed',
      ok: true,
      unverifiable: false,
      fingerprintAtFinish: 'fp',
      selfReview: { status: 'ok', model: 'm', findings: [], scenarioRows: ROWS },
    }),
    loadRecord: async () => null,
    currentFingerprint: async () => 'fp',
    causesNewestFirst: async () => state.causes ?? [],
    entryStatus: async () => 'plan_approved',
    casStatus: async (_t, from, to) => {
      log.order.push(`cas:${to}`);
      if (status !== from) return false;
      log.cas.push({ from, to });
      status = to;
      return true;
    },
    writeQuestion: async (_t, content) => {
      log.order.push('question');
      log.questions.push(content);
    },
    recordTransition: async (input) => {
      log.order.push(`transition:${input.cause}`);
      log.transitions.push(input);
    },
    latestExecutionId: async () => 7,
    resumeRunner: async (_t, receipt) => {
      log.resumes.push(receipt);
    },
    ...over,
  };
  return { deps, log, status: () => status };
}

const readyRecord = {
  runId: 'r1',
  rows: ROWS.map((r) => ({ id: r.id, tests: ['a.test.ts'] })),
  dismissals: [],
};

describe('applySelfCheckHandoff', () => {
  test('ready → proceed without any write', async () => {
    const h = harness({ loadRecord: async () => readyRecord });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('proceed');
    expect(h.log.cas).toEqual([]);
  });

  test('not ready, first time → back to the implementer entry, runner resumed, verifier stopped', async () => {
    const h = harness();
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.status()).toBe('plan_approved');
    expect(h.log.transitions.map((t) => t.cause)).toEqual(['self_check_hold']);
    expect(h.log.transitions[0]!.metadata).toMatchObject({ runId: 'r1', holds: 1 });
    expect(JSON.stringify(h.log.transitions[0]!.metadata)).toContain('no_self_check_record');
    expect(h.log.resumes).toEqual([
      expect.objectContaining({ workflowStatus: 'plan_approved', executionId: 7 }),
    ]);
    expect(h.log.questions).toEqual([]);
  });

  test('second consecutive hold still goes back to the implementer', async () => {
    const h = harness(
      {},
      { status: 'in_progress', causes: ['phase_completed:implementer', 'self_check_hold'] },
    );
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.log.transitions.map((t) => t.cause)).toEqual(['self_check_hold']);
  });

  test('after two holds → a question, written after the status left in_progress', async () => {
    const causes = [
      'phase_completed:implementer',
      'self_check_hold',
      'phase_completed:implementer',
      'self_check_hold',
    ];
    const h = harness({}, { status: 'in_progress', causes });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.status()).toBe('awaiting_question');
    expect(h.log.order).toEqual([
      'cas:plan_approved',
      'question',
      'cas:awaiting_question',
      'transition:self_check_question',
    ]);
    expect(h.log.transitions[0]!.metadata).toMatchObject({
      previousStatus: 'plan_approved',
      kind: 'execution_continuation',
    });
    expect(h.log.resumes).toEqual([]);
  });

  test('a crash while writing the question leaves the task off in_progress and stops', async () => {
    const causes = ['self_check_hold', 'self_check_hold'];
    const h = harness(
      {
        writeQuestion: async () => {
          throw new Error('disk');
        },
      },
      { status: 'in_progress', causes },
    );
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.status()).toBe('plan_approved');
  });

  test('a lost CAS stops without recording or resuming', async () => {
    const h = harness({ casStatus: async () => false });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.log.transitions).toEqual([]);
    expect(h.log.resumes).toEqual([]);
  });

  test("the implementer's own question keeps the task paused", async () => {
    const h = harness({}, { status: 'awaiting_question' });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.log.cas).toEqual([]);
  });

  test.each(['plan_approved', 'verify_done', 'completed'])(
    'status %s → proceed untouched',
    async (s) => {
      const h = harness({}, { status: s });
      expect(await applySelfCheckHandoff(1, h.deps)).toBe('proceed');
      expect(h.log.cas).toEqual([]);
    },
  );

  test('no worktree → proceed (self-verification cannot run)', async () => {
    const h = harness({ findWorktree: async () => null });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('proceed');
  });

  // NOTE: Task 1583 F1 — this used to fail open; it now fails closed (self-check-block.test.ts).
  test('evaluation failure before any write → stop, failed closed', async () => {
    const h = harness({
      latestJob: async () => {
        throw new Error('db');
      },
    });
    const stages: string[] = [];
    const failClosed = async (_t: number, stage: string) => {
      stages.push(stage);
    };
    expect(await applySelfCheckHandoff(1, h.deps, failClosed)).toBe('stop');
    expect(stages).toEqual(['evaluate']);
    expect(h.log.cas).toEqual([]);
  });

  test('RAPITAS_SELF_CHECK_HANDOFF=off restores the old behaviour', async () => {
    process.env.RAPITAS_SELF_CHECK_HANDOFF = 'off';
    try {
      const h = harness();
      expect(await applySelfCheckHandoff(1, h.deps)).toBe('proceed');
    } finally {
      delete process.env.RAPITAS_SELF_CHECK_HANDOFF;
    }
  });

  test('a runner-resume failure does not undo the hold', async () => {
    const h = harness({
      resumeRunner: async () => {
        throw new Error('queue');
      },
    });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.status()).toBe('plan_approved');
  });
});

describe('hold section for the implementer', () => {
  test('renders blockers, rows and dismissals', () => {
    const md = renderHoldSection(
      'ja',
      [{ kind: 'missing_coverage', detail: 'x', ids: ['AC1-boundary'] }],
      ['AC1-main', 'AC1-boundary'],
      { runId: 'r1', rows: [], dismissals: [{ key: 'k', reason: 'covered elsewhere already' }] },
    );
    expect(md).toContain('missing_coverage');
    expect(md).toContain('AC1-boundary');
    expect(md).toContain('covered elsewhere already');
  });

  test('empty when the task was not held in this cycle', async () => {
    findManyTransitions.mockResolvedValueOnce([]);
    const md = await buildSelfCheckHoldSection(1, 'ja', {
      latestJob: async () => null,
      loadRecord: async () => null,
      readTask: async () => null,
    });
    expect(md).toBe('');
  });

  test('carries the last hold into the next implementer run', async () => {
    findManyTransitions.mockResolvedValueOnce([
      {
        cause: 'self_check_hold',
        metadata: JSON.stringify({
          blockers: [{ kind: 'unprocessed_findings', detail: 'd', ids: ['k1'] }],
        }),
      },
    ]);
    const md = await buildSelfCheckHoldSection(1, 'en', {
      latestJob: async () => null,
      loadRecord: async () => null,
      readTask: async () => ({ acceptanceCriteria: JSON.stringify(CRITERIA), description: null }),
    });
    expect(md).toContain('unprocessed_findings');
    expect(md).toContain('AC1-read_failure');
  });
});

describe('hold section outside the held cycle', () => {
  test('an old hold followed by a verify bounce is not shown again', async () => {
    findManyTransitions.mockResolvedValueOnce([
      { cause: 'verify_repair', metadata: '{}' },
      { cause: 'self_check_hold', metadata: JSON.stringify({ blockers: [] }) },
    ]);
    const md = await buildSelfCheckHoldSection(1, 'ja', {
      latestJob: async () => null,
      loadRecord: async () => null,
      readTask: async () => null,
    });
    expect(md).toBe('');
  });
});

describe('title handling around the evaluation', () => {
  test('proceeds when the task is missing', async () => {
    const h = harness({ readTask: async () => null });
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('proceed');
    expect(h.log.cas).toEqual([]);
  });

  test('fails closed with stop when evaluation throws', async () => {
    const h = harness({
      latestJob: async () => {
        throw new Error('db');
      },
    });
    const stages: string[] = [];
    const failClosed = async (_t: number, stage: string) => {
      stages.push(stage);
    };
    expect(await applySelfCheckHandoff(1, h.deps, failClosed)).toBe('stop');
    expect(stages).toEqual(['evaluate']);
  });

  test('passes the task title to the hold record', async () => {
    const causes = ['self_check_hold', 'self_check_hold'];
    const h = harness(
      {
        readTask: async () => ({
          title: 'Distinct title',
          workflowStatus: 'in_progress',
          acceptanceCriteria: JSON.stringify(CRITERIA),
          description: null,
        }),
      },
      { status: 'in_progress', causes },
    );
    expect(await applySelfCheckHandoff(1, h.deps)).toBe('stop');
    expect(h.log.questions.join('\n')).toContain('Distinct title');
  });
});

describe('js/useless-assignment-to-local (CodeQL #1585)', () => {
  test('title is not given an initial value that is always overwritten', async () => {
    const source = await Bun.file(new URL('./self-check-apply.ts', import.meta.url)).text();
    expect(source).not.toMatch(/let title = /);
    expect(source).toMatch(/let title: string;/);
  });
});
