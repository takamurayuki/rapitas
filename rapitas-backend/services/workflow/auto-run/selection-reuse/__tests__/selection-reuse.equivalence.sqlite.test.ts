/**
 * selection-reuse.equivalence.sqlite.test
 *
 * Task 1673, acceptance 4, on a real SQLite database: the selected task, the
 * reason, the refused candidates and the `task.deferred` records are the same
 * with the reuse off (the behaviour before this task), on for the first time,
 * and on for the second time (a reused result). Scenes: a task is selected,
 * every candidate is refused (companion, and head against another theme),
 * open-PR overlap (normal and the strict CI wait), and planless candidates.
 * A scene that selects a task is compared off vs. first only: selecting
 * changes the rows, so a second run is a different input by design.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  cycleEvents,
  db,
  judgementCalls,
  openPrs,
  resetCalls,
} from './selection-reuse.sqlite.test-support';
import {
  deferredEvents,
  markRunning,
  resetDatabase,
  seedAutoRun,
  seedSettings,
  seedSmallTheme,
  seedTask,
  seedTheme,
  smallPlan,
} from './selection-reuse.sqlite.seed.test-support';

const { selectCompanionTask } = await import('../../parallel/companion-selection');
const { selectAndEnqueueNextTask } = await import('../../auto-run-advance-select');
const { configureSelectionReuse, resetSelectionReuse } = await import('../index');
afterAll(() => resetSelectionReuse());

type Mode = 'off' | 'first' | 'second';
type Scene = { themeId: number; ids: number[] };

const RUN = ['src/run/a.ts'];
const FREE = ['src/free/b.ts'];
const PR_FILES = ['src/pr/c.ts'];
const CI_FILES = ['src/ci/d.ts'];

const TASK_KEYS = new Set(['task', 'taskId', 'selected', 'currentTaskId']);

/** Replace task ids with their position so runs on fresh rows compare. */
function normalize(value: unknown, ids: number[], key = ''): unknown {
  const label = (id: number) => (ids.includes(id) ? `T${ids.indexOf(id)}` : id);
  if (typeof value === 'number') {
    if (key === 'theme') return 'THEME';
    return TASK_KEYS.has(key) ? label(value) : value;
  }
  if (typeof value === 'string') {
    return value.replace(/\d+/g, (m) => String(label(Number(m))));
  }
  if (Array.isArray(value)) return value.map((v) => normalize(v, ids, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, ids, k)]));
  }
  return value;
}

async function run(
  mode: Mode,
  seed: () => Promise<Scene>,
  act: (scene: Scene) => Promise<unknown>,
): Promise<unknown> {
  await resetDatabase();
  resetSelectionReuse();
  if (mode === 'off') configureSelectionReuse({ enabled: false });
  const scene = await seed();
  if (mode === 'second') {
    await act(scene);
    cycleEvents.length = 0;
    resetCalls();
  }
  const outcome = await act(scene);
  // The second run really is a reused result, not a fresh judgement.
  if (mode === 'second') expect(judgementCalls()).toBe(0);
  return normalize({ outcome, deferred: deferredEvents() }, scene.ids);
}

async function expectSame(
  modes: Mode[],
  seed: () => Promise<Scene>,
  act: (scene: Scene) => Promise<unknown>,
): Promise<unknown> {
  const results = [];
  for (const mode of modes) results.push(await run(mode, seed, act));
  for (const r of results.slice(1)) expect(r).toEqual(results[0]);
  return results[0];
}

const companion = (s: Scene) =>
  selectCompanionTask(db as never, s.themeId, 'priority', { enqueue: async () => {} });

/** The head of theme B: what got queued and the theme row afterwards. */
const head = async (s: Scene) => {
  await selectAndEnqueueNextTask(db as never, s.themeId, 'priority', 1, new Map());
  const queued = await db.workflowQueueItem.findMany({
    where: { themeId: s.themeId },
    select: { taskId: true, status: true },
  });
  const row = await db.themeAutoRun.findFirst({ where: { themeId: s.themeId } });
  return { queued, currentTaskId: row?.currentTaskId ?? null, status: row?.status };
};

/** A task (id >= 10, so text can name it) that stays unfinished in another theme. */
async function unfinishedTarget(): Promise<number> {
  const other = await seedTheme('other');
  let id = await seedTask(other);
  while (id < 10) id = await seedTask(other);
  return id;
}

/** A task parked on a required CI run, with its open PR. */
async function ciWaitingTask(themeId: number): Promise<number> {
  const id = await seedTask(themeId, { status: 'in-progress', workflowStatus: 'verify_done' });
  await db.workflowTransition.create({
    data: {
      taskId: id,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause: 'verify_awaiting_required_merge',
    },
  });
  openPrs.push({ prNumber: 41, linkedTaskId: id, files: CI_FILES });
  return id;
}

/** Theme A runs one task on RUN; theme B (same repository) has no head yet. */
async function seedHeadScene(candidates: string[][], extra?: (b: number) => Promise<number[]>) {
  await seedSettings(3, 3);
  const a = await seedTheme('a');
  const running = await seedTask(a, { plan: smallPlan(RUN) });
  await markRunning(a, running);
  await seedAutoRun(a, running);
  const b = await seedTheme('b');
  await seedAutoRun(b, null);
  const ids = [running];
  for (const files of candidates) ids.push(await seedTask(b, { plan: smallPlan(files) }));
  if (extra) ids.push(...(await extra(b)));
  return { themeId: b, ids, peerTheme: a };
}

const companionScene = async (candidates: string[][]): Promise<Scene> => {
  const s = await seedSmallTheme(RUN, candidates);
  return { themeId: s.themeId, ids: [s.head, s.companion, ...s.candidates] };
};

describe('使い回しの前後で選定の結果が同じ', () => {
  test('選定される（同伴）', async () => {
    const r = await expectSame(['off', 'first'], () => companionScene([RUN, FREE]), companion);
    expect(r).toMatchObject({ outcome: { selected: 'T3' } });
  });

  test('全件拒否（同伴）', async () => {
    const r = await expectSame(
      ['off', 'first', 'second'],
      () => companionScene([RUN, RUN]),
      companion,
    );
    expect(r).toMatchObject({ outcome: { reason: 'parallel_conflict' } });
    expect((r as { deferred: unknown[] }).deferred).toHaveLength(2);
  });

  test('全件拒否（先頭・他テーマの相手あり）', async () => {
    const r = await expectSame(['off', 'first', 'second'], () => seedHeadScene([RUN, RUN]), head);
    expect(r).toMatchObject({ outcome: { queued: [], currentTaskId: null, status: 'running' } });
    expect((r as { deferred: Array<{ role: string }> }).deferred.map((d) => d.role)).toEqual([
      'head',
      'head',
    ]);
  });

  test('open PR と重なる（通常・同伴）は重ならない候補が無ければ先頭を選ぶ', async () => {
    const seed = async () => {
      const s = await companionScene([PR_FILES]);
      openPrs.push({ prNumber: 40, linkedTaskId: s.ids[0]!, files: PR_FILES });
      return s;
    };
    const r = await expectSame(['off', 'first'], seed, companion);
    expect(r).toMatchObject({ outcome: { selected: 'T2' } });
  });

  test('open PR と重なる（通常・先頭）', async () => {
    const seed = async () => {
      const s = await seedHeadScene([PR_FILES, FREE]);
      openPrs.push({ prNumber: 40, linkedTaskId: s.ids[0]!, files: PR_FILES });
      return s;
    };
    const r = await expectSame(['off', 'first'], seed, head);
    expect(r).toMatchObject({ outcome: { queued: [{ taskId: 'T2' }] } });
  });

  test('open PR と重なる（CI 待ちの厳格・同伴）', async () => {
    const seed = async () => {
      const s = await companionScene([CI_FILES, PR_FILES, RUN]);
      openPrs.push({ prNumber: 40, linkedTaskId: s.ids[0]!, files: PR_FILES });
      s.ids.push(await ciWaitingTask(s.themeId));
      return s;
    };
    const r = await expectSame(['off', 'first', 'second'], seed, companion);
    expect(r).toMatchObject({ outcome: { reason: 'all_overlap_deferred' } });
  });

  test('open PR と重なる（CI 待ちの厳格・先頭）', async () => {
    const seed = async () => {
      const s = await seedHeadScene([CI_FILES, PR_FILES, RUN], async (b) => [
        await ciWaitingTask(b),
      ]);
      openPrs.push({ prNumber: 40, linkedTaskId: s.ids[0]!, files: PR_FILES });
      return s;
    };
    const r = await expectSame(['off', 'first', 'second'], seed, head);
    expect(r).toMatchObject({ outcome: { queued: [], currentTaskId: null } });
    expect((r as { deferred: unknown[] }).deferred.length).toBeGreaterThan(0);
  });

  test('計画の無い候補がある（全件拒否・同伴）', async () => {
    const seed = async () => {
      const s = await companionScene([RUN]);
      const target = await unfinishedTarget();
      const planless = await seedTask(s.themeId, {
        workflowStatus: null,
        description: `#${target} に依存`,
      });
      s.ids.push(target, planless);
      return s;
    };
    const r = await expectSame(['off', 'first', 'second'], seed, companion);
    expect(r).toMatchObject({ outcome: { reason: 'parallel_conflict' } });
  });

  test('計画の無い候補がある（選定される・同伴）', async () => {
    const seed = async () => {
      const s = await companionScene([RUN]);
      s.ids.push(await seedTask(s.themeId, { workflowStatus: null }));
      return s;
    };
    const r = await expectSame(['off', 'first'], seed, companion);
    expect(r).toMatchObject({ outcome: { selected: 'T3' } });
  });
});
