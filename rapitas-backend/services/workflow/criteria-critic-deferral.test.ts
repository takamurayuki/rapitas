/**
 * criteria-critic-deferral.test
 *
 * A research report whose criteria review asks for a rewrite is critiqued only
 * after the criteria are settled (task 2308): judged at save time, the report
 * was rejected for assuming the rewrite, and the question was never asked.
 * Drives the two production entries in save order: the critic gate, then the
 * criteria settlement.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { hasCritiqueInFlight } from './phase-critic/critic-inflight';

type Row = Record<string, unknown>;
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let row: Row;
const events: string[] = [];
let questionFails = false;
let lookups = 0;
/** 1-based task reads that fail. */
let failingLookups: number[] = [];

const prismaStub = {
  task: {
    findUnique: async () => {
      lookups += 1;
      if (failingLookups.includes(lookups)) throw new Error('db down');
      return row;
    },
    update: async (a: { data: Row }) => Object.assign(row, a.data),
  },
};
mock.module('../../config', () => ({ prisma: prismaStub, createLogger: () => noopLogger }));
mock.module('../../config/database', () => ({ prisma: prismaStub }));
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => 'b.log',
}));
mock.module('./workflow-file-utils', () => ({
  writeWorkflowFile: async () => {
    if (questionFails) throw new Error('disk full');
    events.push('question');
  },
  readWorkflowFile: async () => null,
}));
const transitions: Row[] = [];
mock.module('./transition-recorder', () => ({
  recordTransition: async (input: Row) => {
    transitions.push(input);
  },
}));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
mock.module('../task/task-criteria-write', () => ({
  writeTaskCriteria: async (_db: unknown, input: { next: { acceptanceCriteria: string[] } }) => {
    events.push('adopt');
    row.acceptanceCriteria = JSON.stringify(input.next.acceptanceCriteria);
    return { ok: true, revision: 'r' };
  },
}));
let auto: { decision: { action: string; reasons: string[] }; parts: unknown[] } | null = null;
mock.module('./task-fit/auto-split/task-fit-split-judge', () => ({
  judgeAutoSplit: async () => auto,
}));
mock.module('./task-fit/auto-split/task-fit-split', () => ({
  runTaskFitSplit: async () => {
    events.push('split');
    return { ok: true };
  },
  noteSplitFailure: async () => {},
}));
let reject = true;
const applyPhaseCriticGate = mock(async (_a: { content: string }) => {
  events.push('critic');
  if (!reject) return { bounced: false };
  row.workflowStatus = 'draft';
  return { bounced: true, newStatus: 'draft', reasons: ['rewrite assumed'] };
});
mock.module('./phase-critic', () => ({ applyPhaseCriticGate }));

const { runPhaseCriticGate } = await import('../../routes/workflow/handlers/file-save/critic-gate');
const { settleCriteriaFromResearch } = await import('./research-criteria-review');

const TASK_ID = 2308;
const REVISE = {
  verdict: 'revise',
  findings: [{ index: 0, kind: 'unverifiable', problem: '置き場所が走らない' }],
  proposed: ['走る場所の試験が通る'],
};
const report = (block: string | null) =>
  `# 調査\n${block === null ? '' : `\n\`\`\`json criteria-review\n${block}\n\`\`\`\n`}`;
const REVISE_REPORT = report(JSON.stringify(REVISE));

/** Save research.md the way both save paths do: gate first, then settlement. */
async function save(content: string, workflowMode = 'standard') {
  const rejections: unknown[] = [];
  const gate = await runPhaseCriticGate({
    taskId: TASK_ID,
    fileType: 'research',
    newStatus: 'research_done',
    savedContent: content,
    workflowMode,
  });
  const reservedAfterGate = hasCritiqueInFlight(TASK_ID);
  const stopped =
    gate.newStatus === 'research_done' &&
    (await (
      settleCriteriaFromResearch as (
        id: number,
        md: string,
        onRejected: (r: unknown) => void,
      ) => Promise<boolean>
    )(TASK_ID, content, (r) => rejections.push(r)));
  return { gate, stopped, rejections, reservedAfterGate };
}

beforeEach(() => {
  row = {
    id: TASK_ID,
    title: '試験を置く',
    workflowStatus: 'research_done',
    workflowMode: 'standard',
    acceptanceCriteria: '["tests/integration の試験が通る"]',
    autoCreatedFromBacklog: false,
    agentGenerated: false,
    theme: { isDevelopment: true },
  };
  events.length = 0;
  transitions.length = 0;
  applyPhaseCriticGate.mockClear();
  questionFails = false;
  lookups = 0;
  failingLookups = [];
  auto = null;
  reject = true;
});

describe('a pending rewrite on a person’s task', () => {
  it('defers the critic for a pending rewrite', async () => {
    const result = await save(REVISE_REPORT);
    expect(result.gate).toEqual({ newStatus: 'research_done', criticRejection: null });
    expect(result.reservedAfterGate).toBe(true);
    expect(result.stopped).toBe(true);
    expect(row.workflowStatus).toBe('awaiting_question');
    expect(applyPhaseCriticGate).not.toHaveBeenCalled();
    const pause = transitions.find((t) => t.cause === 'criteria_review_question');
    expect(pause?.metadata).toMatchObject({ criticPending: true });
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });

  it('critiques when the question cannot be written', async () => {
    questionFails = true;
    const result = await save(REVISE_REPORT);
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
    expect(result.stopped).toBe(false);
    expect(result.rejections).toEqual([
      expect.objectContaining({ phase: 'research', rolledBackTo: 'draft' }),
    ]);
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });

  // Read 1 is the deferral check, read 2 the settlement's.
  it('critiques when the settlement throws', async () => {
    failingLookups = [2];
    const result = await save(REVISE_REPORT);
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
    expect(result.rejections).toHaveLength(1);
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });

  it('judges at save when the deferral check cannot read the task', async () => {
    failingLookups = [1];
    const result = await save(REVISE_REPORT);
    expect(result.gate.newStatus).toBe('draft');
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });

  it('keeps one reservation and one critique when the same report is saved twice', async () => {
    const params = {
      taskId: TASK_ID,
      fileType: 'research' as const,
      newStatus: 'research_done',
      savedContent: REVISE_REPORT,
      workflowMode: 'standard',
    };
    questionFails = true;
    await runPhaseCriticGate(params);
    await runPhaseCriticGate(params);
    await settleCriteriaFromResearch(TASK_ID, REVISE_REPORT);
    await settleCriteriaFromResearch(TASK_ID, REVISE_REPORT);
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });
});

describe('nothing to wait for', () => {
  it.each([
    ['no block', report(null)],
    ['broken JSON', report('{"verdict":')],
    ['ok', report(JSON.stringify({ verdict: 'ok', findings: [], proposed: [] }))],
  ])('judges at save when there is no pending rewrite (%s)', async (_name, content) => {
    const result = await save(content);
    expect(result.gate.newStatus).toBe('draft');
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
  });

  it('judges at save when there is no pending rewrite (no criteria)', async () => {
    row.acceptanceCriteria = '[]';
    expect((await save(REVISE_REPORT)).gate.newStatus).toBe('draft');
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
  });

  it('leaves lightweight and non-development tasks as before (lightweight)', async () => {
    const result = await save(REVISE_REPORT, 'lightweight');
    expect(applyPhaseCriticGate).not.toHaveBeenCalled();
    expect(result.stopped).toBe(true);
    const pause = transitions.find((t) => t.cause === 'criteria_review_question');
    expect(pause?.metadata).not.toHaveProperty('criticPending');
  });

  it('leaves lightweight and non-development tasks as before (non-development)', async () => {
    row.theme = { isDevelopment: false };
    const result = await save(REVISE_REPORT);
    expect(result.gate.newStatus).toBe('draft');
    expect(applyPhaseCriticGate).toHaveBeenCalledTimes(1);
  });
});

describe('a task the system filed', () => {
  const split = () =>
    `${REVISE_REPORT}\n\`\`\`json task-fit\n{"plannedFiles":["a.ts"],"openDecisions":[]}\n\`\`\`\n`;

  beforeEach(() => {
    row.autoCreatedFromBacklog = true;
    auto = { decision: { action: 'split', reasons: [] }, parts: [{ title: 'p' }] };
  });

  it('adopts before the critic and splits after it', async () => {
    reject = false;
    const result = await save(split());
    expect(events).toEqual(['adopt', 'critic', 'split']);
    expect(result.rejections).toEqual([]);
  });

  it('adopts before the critic and splits after it (rejected: no split)', async () => {
    const result = await save(split());
    expect(events).toEqual(['adopt', 'critic']);
    expect(result.stopped).toBe(false);
    expect(result.rejections).toHaveLength(1);
  });
});
