/**
 * verify-stage-completion tests
 *
 * 完了 is shown only for a verdict that proves this very run. The verifier's own
 * result reads 実行完了 - Ns like any phase, and 完了前の検査中 is never logged.
 * Driven from executePoll through the log transform.
 */
import { executePoll } from '../execution-poll-loop';
import type { PollRefs } from '../execution-poll-shared';
import type { ExecutionStreamState } from '../execution-stream-types';
import { IDLE_POLL_LIMIT } from '../execution-poll-verifier-completion';
import { transformLogsToSimple } from '../../utils/log-transformers';

function makeHarness() {
  let state: ExecutionStreamState = {
    isConnected: true,
    isRunning: true,
    logs: [],
    status: 'running',
    error: null,
    result: null,
  };
  const ref = <T>(current: T) => ({ current });
  const refs: PollRefs = {
    lastProcessedStatusRef: ref<string | null>(null),
    hasAddedFinalLogRef: ref(false),
    lastProcessedQuestionRef: ref<string | null>(null),
    responseGraceUntilRef: ref(0),
    clearedQuestionRef: ref<string | null>(null),
    terminalStatusGraceUntilRef: ref(0),
    lastExecutionIdRef: ref<number | null>(null),
  };
  const cursor = { current: 0 };
  const stop = vi.fn();
  const poll = async (payload: Record<string, unknown>) => {
    global.fetch = (() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(payload),
      })) as unknown as typeof fetch;
    await executePoll(
      1,
      refs,
      cursor,
      (u) => {
        state = typeof u === 'function' ? u(state) : u;
      },
      stop,
    );
  };
  const messages = () => transformLogsToSimple(state.logs).map((e) => e.message);
  return { poll, stop, messages, text: () => messages().join('\n'), state: () => state };
}

const verdict = (state: string, extra: Record<string, unknown> = {}) => ({
  executionId: 5,
  state,
  live: false,
  readable: true,
  stop: null,
  ...extra,
});
const run = (executionStatus: string, completion: unknown, extra = {}) => ({
  executionStatus,
  executionId: 5,
  sessionMode: 'workflow-verifier',
  taskStatus: 'done',
  workflowStatus: 'completed',
  verifyStages: [],
  verifyCompletion: completion,
  ...extra,
});
const row = (stage: string, result: string | null) => ({
  stage,
  stageRunId: `${stage}-1`,
  startedAt: '2026-12-08T00:00:00.000Z',
  result,
  durationMs: result ? 2000 : null,
  reason: null,
});
const OUTPUT = 'Starting execution\n[Result: completed (12.0s)]\n';
const completionClaims = (text: string) =>
  text.split('\n').filter((l) => l === '完了' || /実行が完了|検証フェーズが完了/.test(l));

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

describe('verifier completion', () => {
  it('checking then running stage then done across polls', async () => {
    const h = makeHarness();
    await h.poll(run('completed', verdict('checking'), { output: OUTPUT }));
    expect(h.state().status).toBe('running');
    expect(h.messages()).toContain('実行完了 - 12.0s');
    expect(h.messages()).not.toContain('完了前の検査中');
    expect(completionClaims(h.text())).toEqual([]);

    await h.poll(
      run('running', verdict('checking', { live: true }), {
        verifyStages: [row('pr_creation', null)],
      }),
    );
    expect(completionClaims(h.text())).toEqual([]);

    const done = run('completed', verdict('done'), {
      verifyStages: [row('pr_creation', 'passed')],
    });
    await h.poll(done);
    await h.poll(done);
    // The done marker is written once and is not worded in the log (the badge says it).
    expect(h.state().logs.join('').split('[VerifyStage] done').length - 1).toBe(1);
    expect(completionClaims(h.text())).toEqual([]);
    expect(h.state().status).toBe('completed');
    expect(h.stop).toHaveBeenCalled();
  });

  it.each([
    ['no verdict at all', undefined],
    ['no stages', verdict('checking')],
    ['unreadable records', verdict('checking', { readable: false })],
    ['verdict for another execution is ignored', verdict('done', { executionId: 4 })],
  ])('a completed run with %s never says 完了', async (_name, completion) => {
    const h = makeHarness();
    await h.poll(run('completed', completion, { output: OUTPUT }));
    expect(completionClaims(h.text())).toEqual([]);
    expect(h.messages()).toEqual(['Starting execution', '実行完了 - 12.0s']);
    expect(h.state().status).toBe('running');
    expect(h.state().isRunning).toBe(true);
  });

  it('an unfinished stage over a completed row is not 完了', async () => {
    const h = makeHarness();
    await h.poll(
      run('completed', verdict('checking'), {
        verifyStages: [row('diff_review', 'passed'), row('verification_gate', null)],
      }),
    );
    expect(completionClaims(h.text())).toEqual([]);
  });

  it('idle limit stops polling without completing', async () => {
    const h = makeHarness();
    for (let i = 1; i < IDLE_POLL_LIMIT; i++) await h.poll(run('completed', verdict('checking')));
    expect(h.stop).not.toHaveBeenCalled();
    await h.poll(run('completed', verdict('checking')));
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.state().status).toBe('running');
    expect(completionClaims(h.text())).toEqual([]);
  });

  it('unreadable records keep checking and polling', async () => {
    const h = makeHarness();
    const unreadable = run('completed', verdict('checking', { readable: false }));
    for (let i = 0; i <= IDLE_POLL_LIMIT; i++) await h.poll(unreadable);
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('only consecutive idle polls count toward the limit', async () => {
    const h = makeHarness();
    for (let i = 1; i < IDLE_POLL_LIMIT; i++) await h.poll(run('completed', verdict('checking')));
    await h.poll(run('running', verdict('checking', { live: true })));
    await h.poll(run('completed', verdict('checking')));
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('a stop is named, fails the run and ends the polling', async () => {
    const h = makeHarness();
    const stop = { stage: 'verification_gate', result: 'failed', reason: 'lint failed' };
    await h.poll(run('completed', verdict('stopped', { stop }), { taskStatus: 'blocked' }));
    expect(h.state().logs.join('')).toContain(
      '[VerifyStage] stopped exec=5 stage=verification_gate result=failed reason=lint failed',
    );
    expect(h.text()).not.toContain('停止しました');
    expect(h.state().status).toBe('failed');
    expect(h.stop).toHaveBeenCalled();
  });

  it('keeps following while the task waits for CI', async () => {
    const h = makeHarness();
    await h.poll(
      run('completed', verdict('done'), {
        taskStatus: 'in-progress',
        workflowStatus: 'verify_done',
        verifyStages: [row('pr_creation', 'passed')],
      }),
    );
    // No agent works while CI runs: not 'running', but the poller stays on.
    expect(h.state().status).toBe('completed');
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.state().logs.join('')).toContain('[VerifyStage] awaiting-ci');
    expect(h.text()).not.toContain('CI');
  });

  it('switch response with a new success result reads 実行完了 per run', async () => {
    const h = makeHarness();
    await h.poll({
      executionStatus: 'running',
      executionId: 4,
      sessionMode: 'workflow-implementer',
      output: 'Starting execution\n[Result: completed (3.0s)]\n',
    });
    // Cut at the previous run's offset: no start line of its own.
    await h.poll(
      run('running', verdict('checking', { live: true }), {
        output: '[Result: completed (12.0s)]\n',
        taskStatus: 'in-progress',
      }),
    );
    expect(h.messages()).toContain('実行完了 - 3.0s');
    expect(h.messages()).toContain('実行完了 - 12.0s');
    expect(h.messages()).not.toContain('完了前の検査中');
    expect(completionClaims(h.text())).toEqual([]);
  });

  it('a second result of the same verifier run never says 完了', async () => {
    const h = makeHarness();
    await h.poll(run('running', verdict('checking', { live: true }), { output: OUTPUT }));
    await h.poll(
      run('running', verdict('checking', { live: true }), {
        output: 'Starting execution\n[Result: completed (2.0s)]\n',
      }),
    );
    expect(completionClaims(h.text())).toEqual([]);
  });
});
