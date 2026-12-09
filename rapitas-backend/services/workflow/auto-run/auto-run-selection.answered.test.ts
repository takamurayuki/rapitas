/**
 * auto-run-selection.answered.test
 *
 * Task 1857: through selectNextTask (head and companion alike), a task answered
 * during implementation or verification takes the slot before work that has not
 * started, in the order table O1–O10, and a passed-over one is logged.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import * as observability from '../../observability';
import { selectNextTask } from './auto-run-selection';
import { resetAnsweredLog, setAnsweredEmit } from './answered-resume-priority';
import { noteCandidatesSeen, resetWaitAging, setAgingEmit } from './auto-run-wait-aging';
import { logParallelRejections } from './parallel/parallel-filter';
import { buildParkResult, type ParkKind } from './parallel/parked-mark';
import * as soloDrain from './parallel/solo-drain/solo-drain';
import {
  setupParkedSelection,
  type FakeQueueItem,
} from './parallel/__tests__/fake-park-db.test-support';
import type { ParallelFilter } from './parallel/parallel-types';
import { SUPERVISOR_PICK_LABEL } from './supervisor-pick';

const PICK = JSON.stringify([SUPERVISOR_PICK_LABEL]);
const THRESHOLD = 2_700_000;
let now = 0;
let events: Array<Record<string, unknown>> = [];

beforeEach(() => {
  now = 1_000_000;
  events = [];
  delete process.env.AUTO_RUN_PRIORITY_AGING_MS;
  resetWaitAging(() => now);
  setAgingEmit(() => {});
  resetAnsweredLog(() => now);
  setAnsweredEmit((f) => events.push(f));
});
afterEach(() => {
  resetWaitAging();
  setAgingEmit();
  resetAnsweredLog();
  setAnsweredEmit();
});

const park = (
  taskId: number,
  kind: ParkKind = 'decision',
  peers: number[] = [],
): FakeQueueItem => ({
  id: taskId * 10,
  taskId,
  themeId: 1,
  status: 'queued',
  result: buildParkResult({
    kind,
    peerTaskIds: peers,
    peerPrNumbers: [],
    files: [],
    since: new Date(0).toISOString(),
    until: null,
    reason: 'answered — waiting for a theme slot',
  }),
});

/** A question asked at `stage` and answered. */
const history = (taskId: number, stage = 'plan_approved') => [
  {
    id: taskId * 10 + 1,
    taskId,
    fromStatus: stage,
    toStatus: 'awaiting_question',
    cause: 'file_saved:question',
    metadata: JSON.stringify({ previousStatus: stage }),
    createdAt: new Date(1),
  },
  {
    id: taskId * 10 + 2,
    taskId,
    fromStatus: 'awaiting_question',
    toStatus: stage,
    cause: 'question_resolved',
    metadata: null,
    createdAt: new Date(2),
  },
];

type Spec = Parameters<typeof setupParkedSelection>[0]['candidates'][number];

const answered = (id: number, priority = 'medium', extra: Partial<Spec> = {}): Spec => ({
  id,
  priority,
  ...extra,
});
const unstarted = (id: number, priority = 'high', extra: Partial<Spec> = {}): Spec => ({
  id,
  priority,
  status: 'todo',
  workflowStatus: null,
  ...extra,
});

/** Candidates whose `parks` are answered decision parks with history. */
const setup = (candidates: Spec[], parks: number[] = [1732]) =>
  setupParkedSelection({
    candidates,
    items: parks.map((id) => park(id)),
    history: parks.flatMap((id) => history(id)),
  });

const refuse =
  (...ids: number[]): ParallelFilter =>
  async ({ id }) =>
    ids.includes(id) ? { ok: false, reason: 'file_overlap', detail: 'a.ts' } : { ok: true };

const incident = () => [answered(1732), unstarted(1852)];

describe('task body boundary table', () => {
  test('1732: answered medium beats a new high', async () => {
    const s = setup(incident());
    expect(await s.select()).toMatchObject({ found: true, taskId: 1732 });
    expect(events).toEqual([]);
  });

  test('answered task refused by file_overlap is recorded', async () => {
    const s = setup(incident());
    expect(await s.select(refuse(1732))).toMatchObject({ found: true, taskId: 1852 });
    expect(events).toEqual([
      expect.objectContaining({
        cause: 'answered_not_started',
        task: 1732,
        reason: 'file_overlap',
        chosen: 1852,
      }),
    ]);
  });

  test('held recheck of an answered task is logged', async () => {
    const s = setupParkedSelection({
      candidates: incident(),
      items: [park(1732, 'recheck', [7])],
      history: history(1732),
      head: 7,
    });
    const result = await selectNextTask(s.prisma as unknown as PrismaClient, 1, 'priority', [7], 0);
    expect(result).toMatchObject({ found: true, taskId: 1852 });
    const spy = spyOn(observability, 'logCycleEvent').mockImplementation(() => {});
    try {
      logParallelRejections(1, result.rejected, 'head');
      expect(spy.mock.calls[0]?.[1]).toMatchObject({
        task: 1732,
        cause: 'parallel_rejected',
        reason: 'parked_still_held',
        detail: expect.stringMatching(/^recheck:/),
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('no answered task keeps the order', async () => {
    const s = setup([unstarted(30, 'medium'), unstarted(31, 'high')], []);
    expect(await s.select()).toMatchObject({ found: true, taskId: 31 });
    expect(events).toEqual([]);
  });

  test('unanswered question is not a candidate', async () => {
    const s = setup([answered(1732, 'urgent', { workflowStatus: 'awaiting_question' })]);
    expect(await s.select()).toMatchObject({ found: false });
  });
});

describe('order table', () => {
  test('O1 a solo wait refusal comes before the answered task, and is recorded', async () => {
    const spy = spyOn(soloDrain, 'planSoloDrain').mockImplementation(async (_p, _t, eligible) => ({
      pool: [],
      settle: async (r) => r,
      refusal: {
        found: false,
        reason: 'parallel_conflict',
        rejected: eligible.map((c) => ({ taskId: c.id, reason: 'solo_wait_drain', detail: 'w' })),
      },
    }));
    try {
      expect(await setup(incident()).select()).toMatchObject({ found: false });
      expect(events).toEqual([expect.objectContaining({ task: 1732, reason: 'solo_wait_drain' })]);
    } finally {
      spy.mockRestore();
    }
  });

  test('O1 the solo task runs although an answered task waits', async () => {
    const spy = spyOn(soloDrain, 'planSoloDrain').mockImplementation(async (_p, _t, eligible) => ({
      pool: eligible.filter((c) => c.id === 1852),
      settle: async (r) => r,
    }));
    try {
      expect(await setup(incident()).select()).toMatchObject({ found: true, taskId: 1852 });
      expect(events).toEqual([
        expect.objectContaining({ task: 1732, reason: 'solo_wait_drain', chosen: 1852 }),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('O2 supervisor pick goes first', async () => {
    const s = setup([answered(1732), unstarted(40, 'low', { labels: PICK })]);
    expect(await s.select()).toMatchObject({ found: true, taskId: 40 });
    expect(events).toEqual([
      expect.objectContaining({ task: 1732, reason: 'not_chosen', chosen: 40 }),
    ]);
  });

  test('O3 an answered pick goes before a pick that has not started', async () => {
    const s = setup([
      unstarted(40, 'urgent', { labels: PICK }),
      answered(1732, 'low', { labels: PICK }),
    ]);
    expect(await s.select()).toMatchObject({ found: true, taskId: 1732 });
  });

  test('O4 answered medium goes before a new urgent', async () => {
    const s = setup([unstarted(40, 'urgent'), answered(1732)]);
    expect(await s.select()).toMatchObject({ found: true, taskId: 1732 });
  });

  test('O5 answered goes before a high that waited past the aging threshold', async () => {
    const rows = [unstarted(40, 'high'), answered(1732)];
    const s = setup(rows);
    noteCandidatesSeen(1, [rows[0]!]);
    now += THRESHOLD;
    expect(await s.select()).toMatchObject({ found: true, taskId: 1732 });
  });

  test('O6 answered goes before a released park without an answer', async () => {
    const s = setupParkedSelection({
      candidates: [answered(20, 'urgent'), answered(1732)],
      items: [park(20, 'recheck'), park(1732)],
      history: history(1732),
    });
    expect(await s.select()).toMatchObject({ found: true, taskId: 1732 });
  });

  test('O7 two answered tasks keep priority order', async () => {
    const s = setup([answered(50), answered(51, 'high')], [50, 51]);
    expect(await s.select()).toMatchObject({ found: true, taskId: 51 });
  });

  test('O8 two answered tasks of one priority: the older one', async () => {
    const s = setup([answered(51), answered(50)], [50, 51]);
    expect(await s.select()).toMatchObject({ found: true, taskId: 51 });
  });

  test('O9 an aged answered high goes before an answered urgent that has not aged', async () => {
    const rows = [answered(50, 'urgent'), answered(51, 'high')];
    const s = setup(rows, [50, 51]);
    noteCandidatesSeen(1, [rows[1]!]);
    now += THRESHOLD;
    expect(await s.select()).toMatchObject({ found: true, taskId: 51 });
  });

  test('O10 a refused answered task gives way to the next candidate', async () => {
    const s = setup([answered(50, 'high'), answered(51), unstarted(40)], [50, 51]);
    expect(await s.select(refuse(50))).toMatchObject({ found: true, taskId: 51 });
  });
});

describe('selection entry points', () => {
  test('companion path picks the answered task', async () => {
    const s = setupParkedSelection({
      candidates: incident(),
      items: [park(1732)],
      history: history(1732),
      head: 7,
    });
    const result = await selectNextTask(s.prisma as unknown as PrismaClient, 1, 'priority', [7], 0);
    expect(result).toMatchObject({ found: true, taskId: 1732 });
  });

  test('lightweight research_done is implementation', async () => {
    const pick = async (workflowMode: string) => {
      const s = setupParkedSelection({
        candidates: [
          answered(1732, 'medium', { workflowStatus: 'research_done', workflowMode }),
          unstarted(1852),
        ],
        items: [park(1732)],
        history: history(1732, 'research_done'),
      });
      return s.select();
    };
    expect(await pick('lightweight')).toMatchObject({ taskId: 1732 });
    expect(await pick('standard')).toMatchObject({ taskId: 1852 });
  });

  test('created order still puts answered first', async () => {
    const s = setup([unstarted(40, 'low'), answered(1732), unstarted(41, 'urgent')]);
    const run = (filter?: ParallelFilter) =>
      selectNextTask(
        s.prisma as unknown as PrismaClient,
        1,
        'created',
        [],
        0,
        null,
        undefined,
        filter,
      );
    expect(await run(refuse(1732))).toMatchObject({ taskId: 40 });
    expect(await run()).toMatchObject({ taskId: 1732 });
  });

  test('lost claim of an answered task is recorded', async () => {
    const s = setup(incident());
    // Another selector clears the mark between the read and the claim.
    const filter: ParallelFilter = async ({ id }) => {
      if (id === 1732) s.db.items[0]!.result = null;
      return { ok: true };
    };
    expect(await s.select(filter)).toMatchObject({ found: true, taskId: 1852 });
    expect(events).toEqual([
      expect.objectContaining({ task: 1732, reason: 'parked_claim_lost', chosen: 1852 }),
    ]);
  });

  test('a second selection after the claim leaves no duplicate priority or record', async () => {
    const s = setup(incident());
    expect(await s.select()).toMatchObject({ taskId: 1732 });
    expect(await s.select()).toMatchObject({ taskId: 1852 });
    expect(events).toEqual([]);
  });

  test('no released mark means no transition read', async () => {
    const s = setup(incident(), []);
    const spy = spyOn(s.prisma.workflowTransition, 'findMany');
    await s.select();
    expect(spy).not.toHaveBeenCalled();
  });

  test('transition read failure keeps the order', async () => {
    const s = setup(incident());
    s.prisma.workflowTransition.findMany = async () => {
      throw new Error('db down');
    };
    expect(await s.select()).toMatchObject({ found: true, taskId: 1852 });
  });
});
