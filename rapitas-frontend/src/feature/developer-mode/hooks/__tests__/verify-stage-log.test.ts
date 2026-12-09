/**
 * verify-stage-log tests
 *
 * The execution log of a verifier run shows the verifier and the diff review; the
 * later stages stay as markers and are not shown.
 */
import { executePoll } from '../execution-poll-loop';
import type { PollRefs } from '../execution-poll-shared';
import type { ExecutionStreamState } from '../execution-stream-types';
import { transformLogsToSimple } from '../../utils/log-transformers';

function makeRefs(): PollRefs {
  return {
    lastProcessedStatusRef: { current: null },
    hasAddedFinalLogRef: { current: false },
    lastProcessedQuestionRef: { current: null },
    responseGraceUntilRef: { current: 0 },
    clearedQuestionRef: { current: null },
    terminalStatusGraceUntilRef: { current: 0 },
    lastExecutionIdRef: { current: null },
  };
}

function makeHarness() {
  let state: ExecutionStreamState = {
    isConnected: true,
    isRunning: false,
    logs: [],
    status: 'idle',
    error: null,
    result: null,
  };
  const refs = makeRefs();
  const cursor = { current: 0 };
  const setState = (
    updater: ExecutionStreamState | ((prev: ExecutionStreamState) => ExecutionStreamState),
  ) => {
    state = typeof updater === 'function' ? updater(state) : updater;
  };
  const poll = async (payload: Record<string, unknown>) => {
    global.fetch = (() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(payload),
      })) as unknown as typeof fetch;
    await executePoll(1, refs, cursor, setState, () => {});
  };
  const failedPoll = async () => {
    global.fetch = (() => Promise.resolve({ ok: false, status: 500 })) as unknown as typeof fetch;
    await executePoll(1, refs, cursor, setState, () => {});
  };
  const messages = () => transformLogsToSimple(state.logs).map((e) => e.message);
  /** Logs restored on page load, before the first poll. */
  const seed = (logs: string[]) => setState({ ...state, logs });
  return { poll, failedPoll, seed, messages, getState: () => state };
}

const row = (stage: string, result: string | null, extra: Record<string, unknown> = {}) => ({
  stage,
  stageRunId: `${stage}-1`,
  startedAt: '2026-12-08T00:00:00.000Z',
  result,
  durationMs: result ? 2000 : null,
  reason: null,
  ...extra,
});

const verifier = (executionStatus: string, verifyStages: unknown[], extra = {}) => ({
  executionStatus,
  executionId: 5,
  sessionMode: 'workflow-verifier',
  taskStatus: 'in-progress',
  workflowStatus: 'verify_done',
  verifyStages,
  ...extra,
});

const done = { taskStatus: 'done', workflowStatus: 'completed' };
const verdict = (state: string, stop: unknown = null) => ({
  verifyCompletion: { executionId: 5, state, live: false, readable: true, stop },
});
const stoppedAt = (stage: string, result: string, reason: string) =>
  verdict('stopped', { stage, result, reason });

describe('execution log — post-verify stages', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  // The verify tab shows the verifier and the diff review only (user request, 2026-12-09).
  const raw = (h: ReturnType<typeof makeHarness>) => h.getState().logs.join('');

  it('only the diff review of the post-verify stages is shown', async () => {
    const h = makeHarness();
    await h.poll(verifier('running', [row('diff_review', null)]));
    expect(h.messages()).toEqual(['差分レビューを開始しました']);

    await h.poll(
      verifier(
        'completed',
        [
          row('diff_review', 'passed'),
          row('pre_save_check', 'passed'),
          row('local_commit', 'passed'),
          row('verification_gate', 'passed', { gate: 'reused' }),
          row('base_sync', 'passed'),
          row('push', 'passed'),
          row('pr_creation', 'passed'),
        ],
        { ...done, ...verdict('done') },
      ),
    );
    expect(h.messages()).toEqual(['差分レビューを開始しました', '差分レビュー: 合格（2秒）']);
    // The later stages stay in the log as markers: the card and the badge read them.
    expect(raw(h)).toContain('[VerifyStage] end stage=pr_creation');
    expect(raw(h)).toContain('[VerifyStage] done');
  });

  it('the heading, the later stages, 完了 and the wait for CI are not shown', async () => {
    const h = makeHarness();
    await h.poll(
      verifier(
        'completed',
        [
          row('diff_review', 'passed'),
          row('verification_gate', 'passed'),
          row('pr_creation', 'passed'),
        ],
        verdict('done'),
      ),
    );
    expect(raw(h)).toContain('[VerifyStage] heading');
    expect(raw(h)).toContain('[VerifyStage] awaiting-ci');
    expect(h.messages()).toEqual(['差分レビューを開始しました', '差分レビュー: 合格（2秒）']);
  });

  it('repeated poll does not duplicate rows, and a later stop is not worded in the log', async () => {
    const h = makeHarness();
    const stopped = [row('verification_gate', 'failed', { reason: 'lint failed' })];
    await h.poll(verifier('running', stopped));
    await h.poll(verifier('running', stopped));
    const count = raw(h)
      .split('\n')
      .filter((l) => l.startsWith('[VerifyStage] end')).length;
    expect(count).toBe(1);

    const stop = stoppedAt('verification_gate', 'failed', 'lint failed');
    await h.poll(verifier('completed', stopped, stop));
    expect(raw(h)).toContain('[VerifyStage] stopped exec=5 stage=verification_gate result=failed');
    expect(h.messages()).toEqual([]);
  });

  it('a failed diff review is shown as its result, without the stop sentence', async () => {
    const h = makeHarness();
    const rows = [row('diff_review', 'failed', { reason: 'missing test' })];
    await h.poll(verifier('completed', rows, stoppedAt('diff_review', 'failed', 'missing test')));
    expect(h.messages()).toEqual(['差分レビューを開始しました', '差分レビュー: 失敗（2秒）']);
    const line = transformLogsToSimple(h.getState().logs).find((e) =>
      e.message.startsWith('差分レビュー: '),
    );
    expect(line?.category).toBe('warning');
  });

  it('an interrupted later stage is not worded in the log', async () => {
    const h = makeHarness();
    const stop = stoppedAt('base_sync', 'interrupted', 'server restarted');
    await h.poll(
      verifier('completed', [row('base_sync', 'interrupted', { durationMs: null })], stop),
    );
    expect(raw(h)).toContain('result=interrupted');
    expect(h.messages()).toEqual([]);
  });

  it('an unreviewed stage is worded as not reviewed', async () => {
    const h = makeHarness();
    await h.poll(verifier('completed', [row('diff_review', 'unreviewed')], verdict('done')));
    expect(h.messages()).toContain('差分レビュー: 未レビュー（2秒）');
    expect(h.messages()).not.toContain('差分レビュー: 合格（2秒）');
    const line = transformLogsToSimple(h.getState().logs).find((e) =>
      e.message.startsWith('差分レビュー: '),
    );
    expect(line?.category).toBe('warning');
  });

  it('executePoll renders stages before completion', async () => {
    const h = makeHarness();
    await h.poll(
      verifier('completed', [row('push', 'passed')], {
        ...verdict('done'),
        output: 'last words\n',
      }),
    );
    const text = raw(h);
    expect(text.indexOf('last words')).toBeLessThan(text.indexOf('[VerifyStage] end'));
    expect(text.indexOf('[VerifyStage] end')).toBeLessThan(text.indexOf('[VerifyStage] done'));
  });

  // 実行完了 follows the diff review (user request, 2026-12-09): hidden while it runs.
  it('verifier result line reads 実行完了 like other phases, after the diff review', () => {
    const lines = ['[Result: completed (12.0s)]', '[VerifyStage] start stage=diff_review run=a'];
    expect(transformLogsToSimple(lines).map((e) => e.message)).toEqual([
      '差分レビューを開始しました',
    ]);
    const ended = [
      ...lines,
      '[VerifyStage] end stage=diff_review run=a result=passed ms=2000 gate=-',
    ];
    const messages = transformLogsToSimple(ended).map((e) => e.message);
    expect(messages[messages.length - 1]).toBe('実行完了 - 12.0s');
    expect(messages.join('\n')).not.toContain('検証役の実行が終了');
  });

  it('a result line with no stages keeps its wording', () => {
    const messages = transformLogsToSimple(['[Result: completed (12.0s)]']).map((e) => e.message);
    expect(messages).toEqual(['実行完了 - 12.0s']);
  });

  it('a completed run with no stages logs neither 完了 nor 完了前の検査中', async () => {
    const h = makeHarness();
    await h.poll(verifier('completed', [], done));
    expect(h.messages()).toEqual([]);
  });

  const resultChunk = 'Starting execution\n[Result: completed (12.0s)]\n';
  const withOutput = { output: resultChunk, outputLength: resultChunk.length, executionId: 5 };

  // Also what an unreadable stage list looks like: still running, no rows.
  it('a running verifier with no stage yet shows its result and no 完了', async () => {
    const h = makeHarness();
    await h.poll(verifier('running', [], withOutput));
    expect(h.messages()).toContain('実行完了 - 12.0s');
    expect(h.messages()).not.toContain('完了');
  });

  // The verification's counter-example: output alone, no length and no run id.
  it('a result carried by the response itself is the only line shown', async () => {
    const h = makeHarness();
    await h.poll(verifier('running', [], { output: '[Result: completed (12.0s)]\n' }));
    expect(h.messages()).toEqual(['実行完了 - 12.0s']);
  });

  it('a restored log keeps 実行完了 while the post-verify work runs', async () => {
    const h = makeHarness();
    h.seed([resultChunk]);
    await h.poll(verifier('running', [], { outputLength: resultChunk.length, executionId: 5 }));
    expect(h.messages()).toContain('実行完了 - 12.0s');
    expect(h.messages()).not.toContain('完了前の検査中');
  });

  it('a restored result of an undecidable run is not called 完了', async () => {
    const h = makeHarness();
    h.seed([resultChunk]);
    await h.poll(verifier('running', [], { outputLength: 0, executionId: 6 }));
    expect(h.messages()).not.toContain('完了');
    expect(h.messages()).not.toContain('完了前の検査中');
  });

  it('the poll that switches runs does not reword the previous one', async () => {
    const h = makeHarness();
    h.seed([resultChunk]);
    const implementer = { ...verifier('running', []), sessionMode: 'workflow-implementer' };
    await h.poll({ ...implementer, executionId: 4 });
    await h.poll(verifier('running', [], { outputLength: 900, executionId: 5 }));
    expect(h.messages()).toContain('実行完了 - 12.0s');
  });

  const implementerRun = {
    ...verifier('running', []),
    sessionMode: 'workflow-implementer',
    executionId: 4,
    output: 'Starting execution\n[Result: completed (3.0s)]\n',
  };

  it('the poll that switches runs shows one 実行完了 per run', async () => {
    const h = makeHarness();
    await h.poll(implementerRun);
    await h.poll(verifier('running', [], withOutput));
    expect(h.messages()).toContain('実行完了 - 3.0s');
    expect(h.messages()).toContain('実行完了 - 12.0s');
  });

  // The switching response is cut at the previous run's offset: no start line.
  it('a result arriving with the switch without its start line is its own 実行完了', async () => {
    const h = makeHarness();
    await h.poll({ ...implementerRun, output: 'Starting execution\nold run\n' });
    await h.poll(
      verifier('running', [], { executionId: 5, output: '[Result: completed (12.0s)]\n' }),
    );
    expect(h.messages()).toContain('実行完了 - 12.0s');
  });

  it('later polls of the new run never reword the previous result', async () => {
    const h = makeHarness();
    await h.poll(implementerRun);
    await h.poll(verifier('running', [], { executionId: 5, outputLength: 900 }));
    await h.poll(verifier('running', [], { executionId: 5, output: 'reading\n' }));
    await h.poll(verifier('running', [], { executionId: 5, outputLength: 900 }));
    expect(h.messages()).toContain('実行完了 - 3.0s');
  });

  it('a failed read of the switching poll changes nothing and the retry shows the result', async () => {
    const h = makeHarness();
    await h.poll(implementerRun);
    const before = h.getState().logs;
    await h.failedPoll();
    expect(h.getState().logs).toBe(before);
    await h.poll(verifier('running', [], withOutput));
    expect(h.messages()).toContain('実行完了 - 12.0s');
  });

  it('a second verifier run is marked too, once per run', async () => {
    const h = makeHarness();
    await h.poll(verifier('running', [], withOutput));
    const second = { ...withOutput, executionId: 6, outputLength: resultChunk.length };
    await h.poll(verifier('running', [], { ...second, output: '' }));
    await h.poll(verifier('running', [], second));
    // A repeat carries no new output past the offset.
    await h.poll(verifier('running', [], { ...second, output: '' }));
    const markers = h.getState().logs.join('').split('[VerifyStage] verifier-run').length - 1;
    expect(markers).toBe(2);
  });
});
