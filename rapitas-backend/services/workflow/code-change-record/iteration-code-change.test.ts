/**
 * iteration-code-change.test
 *
 * Real SQLite and real git: the per-run record, the per-round classification
 * built from it, and the phase-timeline response that carries it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { db, disposeHarness, runSegment, seed, write } from './code-change-record.test-harness';
import { REVIEW_COST_COMMAND } from '../../agents/review-cost-rows';

const { classifyIterationCodeChange } = await import('./iteration-code-change');
const { default: phaseTimelineRoutes } =
  await import('../../../routes/workflow/phase-timeline.routes');

afterAll(disposeHarness);

const row = (id: number) => db.agentExecution.findUniqueOrThrow({ where: { id } });
const recordedCount = async (id: number) => {
  const items = JSON.parse((await row(id)).artifacts ?? '[]') as Array<{
    type?: string;
    changedFileCount?: number;
  }>;
  return items.find((item) => item.type === 'code_change')?.changedFileCount;
};

/** A stored record as the writer leaves it, with overridable fields. */
const record = (changedFiles: string[], fields: Record<string, unknown> = {}) => ({
  command: 'execute',
  executionTimeMs: 10,
  artifacts: JSON.stringify([
    {
      type: 'code_change',
      version: 1,
      changedFiles,
      changedFileCount: changedFiles.length,
      incomplete: false,
      open: false,
      logSequence: 0,
      executionTimeMs: 10,
      ...fields,
    },
  ]),
});
const CHANGED = record(['a.ts']);
const UNCHANGED = record([]);
const UNKNOWN = { command: 'execute', executionTimeMs: 10, artifacts: null };
const REVIEW = { command: REVIEW_COST_COMMAND, executionTimeMs: 10, artifacts: null };

describe('recorded runs', () => {
  test('a run with zero changes and a run with changes are told apart', async () => {
    const idle = await seed();
    await runSegment(idle);
    const busy = await seed();
    await runSegment(busy, { work: () => write(busy.repo, 'kept.ts') });

    expect(await recordedCount(idle.id)).toBe(0);
    expect(await recordedCount(busy.id)).toBe(1);

    const rows = new Map([
      [idle.id, await row(idle.id)],
      [busy.id, await row(busy.id)],
    ]);
    expect(classifyIterationCodeChange([idle.id], rows)).toBe('unchanged');
    expect(classifyIterationCodeChange([busy.id], rows)).toBe('changed');
  });
});

describe('classifyIterationCodeChange', () => {
  type Row =
    Parameters<typeof classifyIterationCodeChange>[1] extends ReadonlyMap<number, infer R>
      ? R
      : never;
  const classify = (...list: Row[]) =>
    classifyIterationCodeChange(
      list.map((_, i) => i + 1),
      new Map(list.map((r, i) => [i + 1, r])),
    );

  test.each([
    ['changed wins over unknown', [UNKNOWN, CHANGED], 'changed'],
    ['changed wins over unchanged', [CHANGED, UNCHANGED], 'changed'],
    ['unknown wins over unchanged', [UNCHANGED, UNKNOWN], 'unknown'],
    ['all unchanged', [UNCHANGED, UNCHANGED], 'unchanged'],
    ['a review cost row is ignored', [UNCHANGED, REVIEW], 'unchanged'],
    ['only review cost rows', [REVIEW], 'unknown'],
    ['no runs', [], 'unknown'],
    ['broken artifacts', [{ ...UNKNOWN, artifacts: '{broken' }], 'unknown'],
    ['an open zero-change record', [record([], { open: true })], 'unknown'],
    ['an incomplete zero-change record', [record([], { incomplete: true })], 'unknown'],
  ])('%s', (_name, list, expected) => {
    expect(classify(...(list as Row[]))).toBe(expected as ReturnType<typeof classify>);
  });

  test('a run that is missing from the rows is unknown, not zero changes', () => {
    expect(classifyIterationCodeChange([1, 2], new Map([[1, UNCHANGED]]))).toBe('unknown');
  });
});

describe('GET /workflow/tasks/:taskId/phase-timeline', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute));

  test('implement rounds carry codeChange; other phases do not', async () => {
    const first = await seed();
    const { configId } = await db.agentSession.findUniqueOrThrow({
      where: { id: first.sessionId },
    });
    const { taskId } = await db.developerModeConfig.findUniqueOrThrow({ where: { id: configId } });
    const research = await db.agentSession.create({
      data: { configId, mode: 'workflow-researcher' },
    });
    await db.agentExecution.create({
      data: { sessionId: research.id, command: 'execute', status: 'completed', startedAt: at(0) },
    });

    await db.agentExecution.update({ where: { id: first.id }, data: { startedAt: at(1) } });
    await runSegment(first, { work: () => write(first.repo, 'kept.ts') });
    await db.workflowTransition.create({
      data: {
        taskId,
        actor: 'system',
        cause: 'verify_repair',
        fromStatus: 'verify_done',
        toStatus: 'research_done',
        createdAt: at(2),
      },
    });
    const second = await db.agentExecution.create({
      data: { sessionId: first.sessionId, command: 'execute', status: 'running', startedAt: at(3) },
    });
    await runSegment({ ...first, id: second.id });
    // The diff-review cost row lands in the implementer session without a record.
    await db.agentExecution.create({
      data: {
        sessionId: first.sessionId,
        command: REVIEW_COST_COMMAND,
        status: 'completed',
        startedAt: at(4),
      },
    });

    const response = await phaseTimelineRoutes.handle(
      new Request(`http://localhost/workflow/tasks/${taskId}/phase-timeline`),
    );
    const body = (await response.json()) as {
      phases: Array<{ phaseType: string; iterations: Array<Record<string, unknown>> }>;
    };
    const rounds = (phaseType: string) =>
      body.phases.find((p) => p.phaseType === phaseType)?.iterations ?? [];

    expect(rounds('implement').map((it) => it.codeChange)).toEqual(['changed', 'unchanged']);
    expect(rounds('research')).toHaveLength(1);
    expect('codeChange' in rounds('research')[0]).toBe(false);
  });
});
