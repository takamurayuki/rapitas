/**
 * guard-incident-filer test
 *
 * Verifies NDJSON guard incidents are handled once per (task, kind) and filed under a per-kind dedup key.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// In-memory concern rows and task statuses, so the scenario rows below run the
// real submitConcern dedup instead of a stand-in that never merges anything.
type ConcernRow = { id: number; contentHash: string; sourceId: string };
const concerns: ConcernRow[] = [];
const taskStatuses = new Map<number, string>();

mock.module('../../config/database', () => ({
  prisma: {
    knowledgeEntry: {
      findMany: async ({ where }: { where: { contentHash: string } }) =>
        concerns.filter((c) => c.contentHash === where.contentHash && c.sourceId !== 'resolved'),
      create: async ({ data }: { data: Omit<ConcernRow, 'id'> }) => {
        const row = { ...data, id: concerns.length + 1 };
        concerns.push(row);
        return row;
      },
    },
    theme: { findMany: async () => [], findFirst: async () => null },
    task: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        const status = taskStatuses.get(where.id);
        return status ? { status } : null;
      },
    },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));

const { fileGuardIncidents } = await import('./guard-incident-filer');
const { startBacklogScheduler, stopBacklogScheduler } =
  await import('../scheduling/backlog-scheduler');
type GuardIncidentSubmit = import('./guard-incident-filer').GuardIncidentSubmit;

function setup(lines: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'guard-filer-'));
  writeFileSync(
    join(dir, 'guard-incidents-2026-09-20.ndjson'),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n',
  );
  return dir;
}

describe('fileGuardIncidents', () => {
  test('submits once per task+kind with a per-kind dedup key', async () => {
    const dir = setup([
      { ts: 'a', taskId: 907, kind: 'primary_mutation', command: 'cd /c/x && git pull' },
      { ts: 'b', taskId: 907, kind: 'primary_mutation', command: 'cd /c/x && git pull again' },
      { ts: 'c', taskId: 907, kind: 'process_kill', command: 'taskkill /IM bun.exe' },
    ]);
    const calls: Parameters<GuardIncidentSubmit>[0][] = [];
    const filed = await fileGuardIncidents({
      dir,
      submit: async (input) => {
        calls.push(input);
        return { id: calls.length };
      },
    });
    expect(filed).toBe(2);
    expect(calls.map((c) => c.dedupKey).sort()).toEqual([
      'guard-incident:primary_mutation',
      'guard-incident:process_kill',
    ]);
    expect(calls[0].type).toBe('security');
    expect(calls[0].severity).toBe('high');
    expect(calls[0].originTaskId).toBe(907);
  });

  test('a second pass over the same files files nothing new', async () => {
    const dir = setup([{ ts: 'a', taskId: 5, kind: 'prisma', command: 'prisma generate' }]);
    let n = 0;
    const submit: GuardIncidentSubmit = async () => ({ id: ++n });
    const seen = new Set<string>();
    expect(await fileGuardIncidents({ dir, submit, seen })).toBe(1);
    expect(await fileGuardIncidents({ dir, submit, seen })).toBe(0);
    expect(n).toBe(1);
  });

  test('a restart (fresh in-memory set) does not re-file keys recorded in the sidecar', async () => {
    const dir = setup([{ ts: 'a', taskId: 1006, kind: 'process_kill', command: 'grep "x" f' }]);
    let n = 0;
    const submit: GuardIncidentSubmit = async () => ({ id: ++n });
    expect(await fileGuardIncidents({ dir, submit, seen: new Set() })).toBe(1);
    // New Set = the process restarted and lost processedKeys; the sidecar must carry it.
    expect(await fileGuardIncidents({ dir, submit, seen: new Set() })).toBe(0);
    expect(n).toBe(1);
  });

  test('denials raised by a guard-incident task itself are recorded but never re-filed', async () => {
    const dir = setup([
      {
        ts: 'a',
        taskId: 1016,
        kind: 'process_kill',
        command: "for c in 'grep x f; pkill bun'; do node -e ...",
      },
      { ts: 'b', taskId: 42, kind: 'prisma', command: 'bun run db:prepare:sqlite' },
    ]);
    const calls: Parameters<GuardIncidentSubmit>[0][] = [];
    const filed = await fileGuardIncidents({
      dir,
      submit: async (input) => {
        calls.push(input);
        return { id: calls.length };
      },
      seen: new Set(),
      isGuardTask: async (id) => id === 1016,
    });
    expect(filed).toBe(1);
    expect(calls.map((c) => c.dedupKey)).toEqual(['guard-incident:prisma']);
    // The self-referential key is persisted too, so a restart does not revisit it.
    expect(
      await fileGuardIncidents({
        dir,
        submit: async () => ({ id: 9 }),
        seen: new Set(),
        isGuardTask: async () => false,
      }),
    ).toBe(0);
  });

  test('read-only denials (primary_readonly) are recorded but never filed', async () => {
    const dir = setup([
      { ts: 'a', taskId: 1078, kind: 'primary_readonly', command: 'cd /c/x && git worktree list' },
      { ts: 'b', taskId: 1078, kind: 'primary_mutation', command: 'cd /c/x && git pull' },
    ]);
    const calls: Parameters<GuardIncidentSubmit>[0][] = [];
    const filed = await fileGuardIncidents({
      dir,
      submit: async (input) => {
        calls.push(input);
        return { id: calls.length };
      },
      seen: new Set(),
      isGuardTask: async () => false,
    });
    expect(filed).toBe(1);
    expect(calls.map((c) => c.dedupKey)).toEqual(['guard-incident:primary_mutation']);
    // Persisted like a filed key, so a restart does not reconsider it.
    expect(
      await fileGuardIncidents({
        dir,
        submit: async () => ({ id: 9 }),
        seen: new Set(),
        isGuardTask: async () => false,
      }),
    ).toBe(0);
  });

  test('files under the self-development theme so the origin task theme is not inherited (#1180)', async () => {
    const dir = setup([{ ts: 'a', taskId: 1153, kind: 'primary_mutation', command: 'cd /c/x' }]);
    const calls: Parameters<GuardIncidentSubmit>[0][] = [];
    await fileGuardIncidents({
      dir,
      submit: async (input) => {
        calls.push(input);
        return { id: 1 };
      },
      seen: new Set(),
      isGuardTask: async () => false,
      resolveThemeId: async () => 42,
    });
    expect(calls[0].themeId).toBe(42);
    expect(calls[0].originTaskId).toBe(1153);
  });

  test('omits themeId when no self-development theme resolves', async () => {
    const dir = setup([{ ts: 'a', taskId: 1153, kind: 'primary_mutation', command: 'cd /c/x' }]);
    const calls: Parameters<GuardIncidentSubmit>[0][] = [];
    await fileGuardIncidents({
      dir,
      submit: async (input) => {
        calls.push(input);
        return { id: 1 };
      },
      seen: new Set(),
      isGuardTask: async () => false,
      resolveThemeId: async () => null,
    });
    expect('themeId' in calls[0]).toBe(false);
  });

  test('still files (without themeId) when theme resolution throws', async () => {
    const dir = setup([{ ts: 'a', taskId: 1153, kind: 'primary_mutation', command: 'cd /c/x' }]);
    const calls: Parameters<GuardIncidentSubmit>[0][] = [];
    const filed = await fileGuardIncidents({
      dir,
      submit: async (input) => {
        calls.push(input);
        return { id: 1 };
      },
      seen: new Set(),
      isGuardTask: async () => false,
      resolveThemeId: async () => {
        throw new Error('boom');
      },
    });
    expect(filed).toBe(1);
    expect('themeId' in calls[0]).toBe(false);
  });

  test('a missing directory is a no-op', async () => {
    expect(
      await fileGuardIncidents({
        dir: join(tmpdir(), 'nope-guard-xyz'),
        submit: async () => ({ id: 1 }),
      }),
    ).toBe(0);
  });

  test('a failed submission is retried on the next pass', async () => {
    const dir = setup([{ ts: 'a', taskId: 1, kind: 'prisma', command: 'x' }]);
    const seen = new Set<string>();
    expect(
      await fileGuardIncidents({
        dir,
        seen,
        submit: async () => {
          throw new Error('db down');
        },
      }),
    ).toBe(0);
    expect(await fileGuardIncidents({ dir, seen, submit: async () => ({ id: 1 }) })).toBe(1);
  });
});

describe('one filing per denial kind', () => {
  const TASK_A = 101;
  const TASK_B = 102;
  const TASK_C = 103;
  const FOLLOW_UP = 500;

  beforeEach(() => {
    concerns.length = 0;
    taskStatuses.clear();
  });

  const denial = (taskId: number, kind: string) => ({ taskId, kind, command: 'cd /c/x' });

  // No `submit` override: the production submitConcern decides whether to merge.
  const pass = (dir: string, seen: Set<string>) =>
    fileGuardIncidents({
      dir,
      seen,
      isGuardTask: async () => false,
      resolveThemeId: async () => 1,
    });

  const append = (dir: string, record: object) =>
    appendFileSync(join(dir, 'guard-incidents-2026-09-20.ndjson'), JSON.stringify(record) + '\n');

  /** Files task A's denial and promotes the concern to a follow-up task. */
  async function fileFirst(status: string): Promise<{ dir: string; seen: Set<string> }> {
    const dir = setup([denial(TASK_A, 'primary_mutation')]);
    const seen = new Set<string>();
    await pass(dir, seen);
    concerns[0].sourceId = `task_${FOLLOW_UP}`;
    taskStatuses.set(FOLLOW_UP, status);
    return { dir, seen };
  }

  /**
   * Starts the production scheduler and keeps hold of the filer's timer callback,
   * so the pass runs with every default (log dir, seen set, submitConcern).
   */
  function startSchedulerCapturingFiler(dir: string) {
    const previousDir = process.env.RAPITAS_GUARD_LOG_DIR;
    process.env.RAPITAS_GUARD_LOG_DIR = dir;
    const realSetInterval = globalThis.setInterval;
    let filer: (() => void) | undefined;
    globalThis.setInterval = ((callback: () => void, ms: number) => {
      if (ms === 5 * 60_000) filer = callback;
      return 1;
    }) as unknown as typeof setInterval;
    try {
      startBacklogScheduler();
    } finally {
      globalThis.setInterval = realSetInterval;
    }

    return {
      /** Fires the timer once and waits until the pass records `filedKey`. */
      async runFiler(filedKey: string): Promise<void> {
        expect(filer).toBeDefined();
        filer?.();
        const state = join(dir, 'guard-incidents-filed.json');
        const deadline = Date.now() + 3_000;
        while (!(existsSync(state) && readFileSync(state, 'utf8').includes(filedKey))) {
          if (Date.now() > deadline) throw new Error(`filer never recorded ${filedKey}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
      stop(): void {
        stopBacklogScheduler();
        if (previousDir === undefined) delete process.env.RAPITAS_GUARD_LOG_DIR;
        else process.env.RAPITAS_GUARD_LOG_DIR = previousDir;
      },
    };
  }

  test('row 1: the first primary_mutation files a concern', async () => {
    await pass(setup([denial(TASK_A, 'primary_mutation')]), new Set());
    expect(concerns).toHaveLength(1);
  });

  test('row 2: the same kind from another task joins the unfinished filing', async () => {
    const dir = setup([denial(TASK_A, 'primary_mutation')]);
    const scheduled = startSchedulerCapturingFiler(dir);
    try {
      await scheduled.runFiler(`guard-incident:${TASK_A}:primary_mutation`);
      concerns[0].sourceId = `task_${FOLLOW_UP}`;
      taskStatuses.set(FOLLOW_UP, 'in_progress');
      append(dir, denial(TASK_B, 'primary_mutation'));
      await scheduled.runFiler(`guard-incident:${TASK_B}:primary_mutation`);
      expect(concerns).toHaveLength(1);
    } finally {
      scheduled.stop();
    }
    // The joined denial is recorded too: once the follow-up closes and the
    // process restarts, task B's old log line must not file a new concern.
    taskStatuses.set(FOLLOW_UP, 'done');
    await pass(dir, new Set());
    expect(concerns).toHaveLength(1);
  });

  test('row 3: the same kind files again once the follow-up task is done', async () => {
    const { dir, seen } = await fileFirst('done');
    append(dir, denial(TASK_C, 'primary_mutation'));
    await pass(dir, seen);
    expect(concerns).toHaveLength(2);
  });

  test('row 4: a different kind files while the first is unfinished', async () => {
    const { dir, seen } = await fileFirst('in_progress');
    append(dir, denial(TASK_B, 'prisma'));
    await pass(dir, seen);
    expect(concerns).toHaveLength(2);
  });

  test('row 5: the same task and kind is not counted again after a restart', async () => {
    // Follow-up done, so only the sidecar can stop a second filing.
    const { dir } = await fileFirst('done');
    append(dir, denial(TASK_A, 'primary_mutation'));
    await pass(dir, new Set());
    expect(concerns).toHaveLength(1);
    // The sidecar key format must not change, or past denials would all re-file.
    expect(JSON.parse(readFileSync(join(dir, 'guard-incidents-filed.json'), 'utf8'))).toEqual([
      `guard-incident:${TASK_A}:primary_mutation`,
    ]);
  });

  test('row 6: a read-only denial files nothing', async () => {
    await pass(setup([denial(TASK_A, 'primary_readonly')]), new Set());
    expect(concerns).toHaveLength(0);
  });
});
