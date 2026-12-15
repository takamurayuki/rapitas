/**
 * answered-resume-priority.test
 *
 * Task 1857: which released parks count as work a person's answer unblocked (the
 * decision table of the stage and the transition history), the single history
 * read, the stable reorder and the throttled "did not start" record.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import {
  findAnsweredResumes,
  isAnsweredResume,
  putAnsweredFirst,
  recordAnsweredOutcome,
  resetAnsweredLog,
  setAnsweredEmit,
  type AnsweredTransition,
} from './answered-resume-priority';
import type { ParkedItem } from './parallel/parked-item';
import type { ParkKind } from './parallel/parked-mark';

let nextId = 1;
const row = (
  fromStatus: string | null,
  toStatus: string,
  cause: string,
  extra: Partial<AnsweredTransition> = {},
): AnsweredTransition => {
  const id = nextId++;
  return {
    id,
    taskId: 1,
    fromStatus,
    toStatus,
    cause,
    metadata: null,
    createdAt: new Date(id * 1000),
    ...extra,
  };
};
const question = (from: string) =>
  row(from, 'awaiting_question', 'file_saved:question', {
    metadata: JSON.stringify({ previousStatus: from }),
  });
const answer = (to: string) => row('awaiting_question', to, 'question_resolved');

const at = (workflowStatus: string | null, workflowMode = 'standard') => ({
  workflowStatus,
  workflowMode,
});

beforeEach(() => {
  nextId = 1;
});

describe('isAnsweredResume', () => {
  test('decision without history uses the current stage', () => {
    expect(isAnsweredResume('decision', [], at('plan_approved'))).toBe(true);
    expect(isAnsweredResume('decision', [], at('in_progress'))).toBe(true);
    expect(isAnsweredResume('decision', [], at('plan_created'))).toBe(false);
    expect(isAnsweredResume('decision', [], at('research_done'))).toBe(false);
  });

  test('a recheck without question history is not prioritized', () => {
    expect(isAnsweredResume('recheck', [], at('plan_approved'))).toBe(false);
  });

  test('a task restarted to null or draft is not prioritized', () => {
    const rows = [question('plan_approved'), answer('plan_approved')];
    expect(isAnsweredResume('decision', rows, at(null))).toBe(false);
    expect(isAnsweredResume('decision', rows, at('draft'))).toBe(false);
  });

  test('other park kinds are never prioritized', () => {
    const rows = [question('plan_approved'), answer('plan_approved')];
    for (const kind of ['approval', 'overlap', 'dependency', 'operator'] as const) {
      expect(isAnsweredResume(kind, rows, at('plan_approved'))).toBe(false);
    }
  });

  test('lightweight research_done is implementation', () => {
    const rows = [question('research_done'), answer('research_done')];
    expect(isAnsweredResume('decision', rows, at('research_done', 'lightweight'))).toBe(true);
    expect(isAnsweredResume('decision', rows, at('research_done', 'standard'))).toBe(false);
  });

  test('falls back to fromStatus', () => {
    const rows = [row('in_progress', 'awaiting_question', 'x'), answer('in_progress')];
    expect(isAnsweredResume('recheck', rows, at('in_progress'))).toBe(true);
  });

  test('malformed metadata is tolerated', () => {
    for (const metadata of ['{not json', 'null', '[1]', '{"previousStatus":5}']) {
      const rows = [
        row('plan_approved', 'awaiting_question', 'x', { metadata }),
        answer('plan_approved'),
      ];
      expect(isAnsweredResume('recheck', rows, at('plan_approved'))).toBe(true);
    }
  });

  test('answered then replanned stays prioritized', () => {
    const rows = [
      question('plan_approved'),
      answer('plan_approved'),
      row('plan_approved', 'research_done', 'plan_revision'),
      question('plan_created'),
      answer('plan_created'),
    ];
    expect(isAnsweredResume('decision', rows, at('plan_approved'))).toBe(true);
  });

  test('research-stage answer is not prioritized', () => {
    const rows = [question('draft'), answer('draft'), question('plan_created'), answer('x')];
    expect(isAnsweredResume('decision', rows, at('plan_approved'))).toBe(false);
    expect(isAnsweredResume('recheck', rows, at('plan_approved'))).toBe(false);
  });

  test('an unresolved question does not prioritize a recheck', () => {
    expect(isAnsweredResume('recheck', [question('plan_approved')], at('plan_approved'))).toBe(
      false,
    );
  });

  test('completed stage drops recheck priority', () => {
    const done: Array<[string, AnsweredTransition]> = [
      ['plan_approved', row('plan_approved', 'in_progress', 'phase_completed:implementer')],
      ['plan_approved', row('in_progress', 'in_progress', 'phase_completed:verifier')],
      ['in_progress', row('in_progress', 'verify_done', 'file_saved:verify')],
      ['in_progress', row('verify_done', 'completed', 'pr_merged')],
    ];
    for (const [stage, finished] of done) {
      const rows = [
        { ...question(stage), id: 1, createdAt: new Date(1) },
        { ...answer(stage), id: 2, createdAt: new Date(2) },
        { ...finished, id: 3, createdAt: new Date(3) },
      ];
      expect(isAnsweredResume('recheck', rows, at('in_progress'))).toBe(false);
    }
  });

  test('an implementer completion does not finish a verify-stage question', () => {
    const rows = [
      question('in_progress'),
      answer('in_progress'),
      row('in_progress', 'in_progress', 'phase_completed:implementer'),
      row('verify_done', 'verify_done', 'note'),
    ];
    expect(isAnsweredResume('recheck', rows, at('in_progress'))).toBe(true);
  });

  test('same timestamp rows are ordered by id', () => {
    const same = new Date(5);
    const rows = [
      row('in_progress', 'in_progress', 'phase_completed:implementer', { id: 3, createdAt: same }),
      row('awaiting_question', 'plan_approved', 'question_resolved', { id: 2, createdAt: same }),
      row('plan_approved', 'awaiting_question', 'q', { id: 1, createdAt: same }),
    ];
    // By id the completion comes after the answer, so the stage is finished.
    expect(isAnsweredResume('recheck', rows, at('in_progress'))).toBe(false);
  });
});

const parked = (taskId: number, kind: ParkKind): [number, ParkedItem] => [
  taskId,
  {
    id: taskId,
    taskId,
    themeId: 1,
    result: '',
    mark: {
      kind,
      peerTaskIds: [],
      peerPrNumbers: [],
      files: [],
      since: '',
      until: null,
      reason: '',
    },
  },
];

function client(rows: AnsweredTransition[] | Error) {
  const reads: unknown[] = [];
  const prisma = {
    workflowTransition: {
      findMany: async (a: unknown) => {
        reads.push(a);
        if (rows instanceof Error) throw rows;
        return rows;
      },
    },
  };
  return { prisma: prisma as unknown as PrismaClient, reads };
}

const candidates = [
  { id: 1, workflowStatus: 'plan_approved' },
  { id: 2, workflowStatus: 'plan_approved' },
  { id: 3, workflowStatus: null },
];

describe('findAnsweredResumes', () => {
  test('no released mark means no transition read', async () => {
    const c = client([]);
    expect([...(await findAnsweredResumes(c.prisma, candidates, new Map()))]).toEqual([]);
    const others = new Map([parked(1, 'approval'), parked(3, 'decision')]);
    expect([...(await findAnsweredResumes(c.prisma, candidates, others))]).toEqual([]);
    expect(c.reads).toHaveLength(0);
  });

  test('reads the history of all released tasks once and splits it by task', async () => {
    const c = client([{ ...question('draft'), taskId: 2 }]);
    const released = new Map([parked(1, 'decision'), parked(2, 'decision')]);
    expect([...(await findAnsweredResumes(c.prisma, candidates, released))]).toEqual([1]);
    expect(c.reads).toHaveLength(1);
    expect(c.reads[0]).toMatchObject({ where: { taskId: { in: [1, 2] } } });
  });

  test('transition read failure keeps the order', async () => {
    const c = client(new Error('db down'));
    const released = new Map([parked(1, 'decision')]);
    expect([...(await findAnsweredResumes(c.prisma, candidates, released))]).toEqual([]);
  });
});

describe('putAnsweredFirst', () => {
  test('keeps the order inside each group; nothing answered returns the input', () => {
    const list = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
    expect(putAnsweredFirst(list, new Set([4, 2])).map((c) => c.id)).toEqual([2, 4, 1, 3]);
    expect(putAnsweredFirst(list, new Set())).toBe(list);
  });
});

describe('recordAnsweredOutcome', () => {
  let now = 0;
  let events: Array<Record<string, unknown>> = [];
  beforeEach(() => {
    now = 1_000_000;
    events = [];
    resetAnsweredLog(() => now);
    setAnsweredEmit((f) => events.push(f));
  });
  afterEach(() => {
    resetAnsweredLog();
    setAnsweredEmit();
  });
  const record = (chosen: number) =>
    recordAnsweredOutcome(1, new Set([5]), { found: true, taskId: chosen }, new Set([5, 6, 7]));

  test('log throttle boundary', () => {
    record(6);
    now += 299_999;
    record(6);
    expect(events).toHaveLength(1);
    now += 1;
    record(6);
    expect(events).toHaveLength(2);
  });

  test('another chosen task or reason is a new line; the chosen one is silent', () => {
    record(6);
    record(7);
    record(5);
    expect(events.map((e) => e.chosen)).toEqual([6, 7]);
  });

  test('names the open-PR deferral and the candidate left out of the pool', () => {
    recordAnsweredOutcome(1, new Set([5]), { found: true, taskId: 6, deferred: [5] }, new Set([5]));
    recordAnsweredOutcome(1, new Set([8]), { found: true, taskId: 6 }, new Set([6]));
    expect(events.map((e) => [e.task, e.reason])).toEqual([
      [5, 'open_pr_overlap'],
      [8, 'solo_wait_drain'],
    ]);
  });
});
