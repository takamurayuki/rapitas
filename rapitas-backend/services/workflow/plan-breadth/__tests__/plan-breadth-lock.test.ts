/**
 * plan-breadth gate vs. concurrent plan saves (task 1679, R1): a verdict applies
 * only to the body it judged, and no save slips between that match and the
 * archive. Saves go through the real withPlanWriteLock; the database is a double
 * whose hooks fix the moment of each interruption.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const repo = mkdtempSync(join(tmpdir(), 'plan-breadth-lock-'));
mkdirSync(join(repo, 'pkg', 'big'), { recursive: true });
for (let i = 0; i < 31; i++) writeFileSync(join(repo, 'pkg', 'big', `f${i}.ts`), '');
execFileSync('git', ['init', '-q'], { cwd: repo });
afterAll(() => rmSync(repo, { recursive: true, force: true }));

type Row = { cause: string; metadata: string };
let rows: Row[] = [];
let status = 'plan_created';
let plan: string | null = null;
let archived: string[] = [];
let events: string[] = [];
let fail: 'read' | 'count' | 'archive' | null = null;
const hooks: Partial<Record<'counting' | 'read' | 'committed', () => unknown>> = {};
/** Runs a hook once. */
const fire = async (name: keyof typeof hooks) => {
  const hook = hooks[name];
  delete hooks[name];
  await hook?.();
};

const match = (w: { cause?: string; metadata?: { contains: string } }) =>
  rows.filter(
    (r) =>
      (!w.cause || r.cause === w.cause) &&
      (!w.metadata || r.metadata.includes(w.metadata.contains)),
  );
const prisma = {
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const result = await fn(prisma);
    await fire('committed');
    return result;
  },
  task: {
    findUnique: async () => ({ workflowStatus: status, workingDirectory: repo, theme: null }),
    updateMany: async (a: { where: { workflowStatus: string }; data: Record<string, string> }) => {
      if (a.where.workflowStatus !== status) return { count: 0 };
      status = a.data.workflowStatus;
      return { count: 1 };
    },
  },
  agentSession: {
    findFirst: async () => {
      await fire('counting');
      return null;
    },
  },
  workflowFile: {
    findFirst: async () => {
      if (fail === 'read') throw new Error('read failed');
      const seen = plan === null ? null : { content: plan };
      await fire('read');
      return seen;
    },
  },
  workflowTransition: {
    findFirst: async (a: { where: Parameters<typeof match>[0]; skip?: number }) =>
      [...match(a.where)].reverse()[a.skip ?? 0] ?? null,
    count: async (a: { where: Parameters<typeof match>[0] }) => {
      if (fail === 'count') throw new Error('count failed');
      return match(a.where).length;
    },
    create: async (a: { data: Row }) => rows.push(a.data),
  },
};
const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
const logging = { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '' };
mock.module('../../../../config', () => ({ prisma, ...logging }));
mock.module('../../../../config/logger', () => logging);
mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => undefined,
}));
mock.module('../../transition-recorder', () => ({
  recordTransition: async (t: { cause: string; metadata?: unknown }) => {
    rows.push({ cause: t.cause, metadata: JSON.stringify(t.metadata ?? {}) });
  },
}));
mock.module('../../workflow-file-utils', () => ({
  // Like the real one: takes whatever row is live when it gets there, no lock.
  archiveWorkflowFile: async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (fail === 'archive' || plan === null) return false;
    archived.push(plan);
    plan = null;
    events.push('archived');
    return true;
  },
}));
const scheduleWorkflowRedispatch = mock(() => {});
mock.module('../../workflow-redispatch', () => ({ scheduleWorkflowRedispatch }));

const { applyPlanBreadthGate } = await import('../plan-breadth-gate');
const { isHeldForBreadth } = await import('../plan-breadth-records');
const { withPlanWriteLock } = await import('../../plan-growth/plan-version-record');

const planWith = (file: string, note = '') =>
  `# 実装計画${note}\n\n\`\`\`json:plan-declaration\n{"version":1,"files":["${file}"]}\n\`\`\`\n`;
const BROAD = planWith('pkg/big/**');
const NEWER = planWith('pkg/big/f1.ts');

/** Another save of the same task, serialised like writeWorkflowFile does. */
const saveNewer = () =>
  withPlanWriteLock(1679, async () => {
    plan = NEWER;
    events.push('saved');
  });
const judge = (content = BROAD) => applyPlanBreadthGate({ taskId: 1679, content });
const causes = () => rows.map((r) => r.cause);

beforeEach(() => {
  rows = [];
  status = 'plan_created';
  plan = BROAD;
  archived = [];
  events = [];
  fail = null;
  for (const name of Object.keys(hooks)) delete hooks[name as keyof typeof hooks];
  scheduleWorkflowRedispatch.mockClear();
});

describe('another save interrupts the check', () => {
  test('during counting: the old verdict is dropped', async () => {
    hooks.counting = saveNewer;
    expect((await judge()).bounced).toBe(false);
    expect(plan).toBe(NEWER);
    expect(status).toBe('plan_created');
    expect(rows).toHaveLength(0);
    expect(archived).toHaveLength(0);
    expect(scheduleWorkflowRedispatch).not.toHaveBeenCalled();
  });

  test('after the body match: the save waits until the archive is done', async () => {
    let saved: Promise<void> | undefined;
    hooks.read = () => {
      saved = saveNewer();
    };
    expect((await judge()).bounced).toBe(true);
    await saved;
    expect(events).toEqual(['archived', 'saved']);
    expect(archived).toEqual([BROAD]);
    expect(plan).toBe(NEWER);
    // Not plan_created, so auto-approval cannot take the unjudged body.
    expect(status).toBe('research_done');
  });

  test('after the bounce commits: the newer body is not archived', async () => {
    let saved: Promise<void> | undefined;
    hooks.committed = () => {
      saved = saveNewer();
    };
    expect((await judge()).bounced).toBe(true);
    await saved;
    expect(events).toEqual(['archived', 'saved']);
    expect(archived).toEqual([BROAD]);
    expect(plan).toBe(NEWER);
  });
});

describe('a failure inside the lock leaves it usable', () => {
  const nextSaveRuns = async () => {
    await saveNewer();
    expect(plan).toBe(NEWER);
  };

  test('an unreadable body is not sent back', async () => {
    fail = 'read';
    expect((await judge()).bounced).toBe(false);
    expect(status).toBe('plan_created');
    expect(plan).toBe(BROAD);
    expect(rows).toHaveLength(0);
    await nextSaveRuns();
  });

  test('a missing body is not sent back', async () => {
    plan = null;
    expect((await judge()).bounced).toBe(false);
    expect(rows).toHaveLength(0);
    await nextSaveRuns();
  });

  test('a failed bounce count is exhausted and holds the body', async () => {
    fail = 'count';
    expect((await judge()).bounced).toBe(false);
    expect(causes()).toEqual(['plan_breadth_exhausted']);
    expect(await isHeldForBreadth(1679, BROAD)).toBe(true);
    await nextSaveRuns();
  });

  test('a failed archive keeps the body, held', async () => {
    fail = 'archive';
    expect((await judge()).bounced).toBe(true);
    expect(plan).toBe(BROAD);
    expect(await isHeldForBreadth(1679, BROAD)).toBe(true);
    await nextSaveRuns();
  });
});

describe('matching the judged body', () => {
  test('an unsanitised input matches the sanitised stored body', async () => {
    const stored = planWith('pkg/big/**').trim();
    plan = stored;
    expect((await judge(`${stored}���`)).bounced).toBe(true);
    expect(archived).toEqual([stored]);
    // The record carries the stored body's hash, which the hold compares.
    expect(await isHeldForBreadth(1679, stored)).toBe(true);
  });

  test('a different stored body is left alone', async () => {
    plan = planWith('pkg/big/**', ' v2');
    expect((await judge()).bounced).toBe(false);
    expect(rows).toHaveLength(0);
    expect(archived).toHaveLength(0);
  });
});
