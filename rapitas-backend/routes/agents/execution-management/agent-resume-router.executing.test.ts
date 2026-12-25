/**
 * agent-resume-router.executing.test
 *
 * GET /tasks/executing (polled every 5 s) must sum finished run time through
 * the sessionId index, per task, without reading the whole execution table.
 */
import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import {
  executionReads,
  expectBySession,
  reset,
} from '../../../services/workflow/auto-run/task-execution-sessions.test-support';

const { agentResumeRouter } = await import('./agent-resume-router');

const running = (id: number, taskId: number) => ({
  id,
  status: 'running',
  startedAt: new Date(),
  heartbeatAt: new Date(),
  session: { id: 11, createdAt: new Date(), config: { taskId } },
});

async function getExecuting(): Promise<Array<{ activeTimeMs: number }>> {
  const app = new Elysia().use(agentResumeRouter);
  const res = await app.handle(new Request('http://localhost/tasks/executing'));
  return (await res.json()) as Array<{ activeTimeMs: number }>;
}

const rows = (args: Record<string, unknown>) =>
  JSON.stringify(args.where).includes('completedAt')
    ? [
        {
          startedAt: new Date(0),
          completedAt: new Date(5000),
          session: { config: { taskId: 7 } },
        },
      ]
    : [running(1, 7)];

describe('GET /tasks/executing', () => {
  test('route: executing tasks read by session ids', async () => {
    reset({ 'agentExecution.findMany': rows });
    const body = await getExecuting();
    expect(body[0].activeTimeMs).toBe(5000);
    // The first read lists running rows by status; the second sums by session.
    expectBySession(executionReads().slice(1));
  });

  test('route: a waiting row returns its answer options parsed from the stored JSON', async () => {
    const details = { options: [{ label: 'develop' }, { label: 'release' }], multiSelect: false };
    reset({
      'agentExecution.findMany': (args) =>
        JSON.stringify(args.where).includes('completedAt')
          ? []
          : [
              {
                ...running(2, 8),
                status: 'waiting_for_input',
                question: 'どちら？',
                questionDetails: JSON.stringify(details),
              },
            ],
    });
    const app = new Elysia().use(agentResumeRouter);
    const res = await app.handle(new Request('http://localhost/tasks/executing'));
    const body = (await res.json()) as Array<{ questionDetails: unknown }>;
    expect(body[0].questionDetails).toEqual(details);
    const select = executionReads()[0].args.select as Record<string, unknown>;
    expect(select.questionDetails).toBe(true);
  });

  test('route: an executing task without sessions sums nothing', async () => {
    reset({ 'agentExecution.findMany': rows }, []);
    const body = await getExecuting();
    expect(body[0].activeTimeMs).toBe(0);
    expect(executionReads()).toHaveLength(1);
  });
});
