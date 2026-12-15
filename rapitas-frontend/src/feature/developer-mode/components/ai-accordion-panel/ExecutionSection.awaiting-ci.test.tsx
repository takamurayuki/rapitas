/**
 * ExecutionSection.awaiting-ci.test
 *
 * Checks passed, the PR exists and CI is still running: no agent is working, so
 * the panel shows no stop button, while the poller keeps following. Driven from
 * executePoll and the mount-time restore down to the rendered section.
 */
import { render, screen } from '@testing-library/react';
import { ExecutionSection, type ExecutionSectionProps } from './ExecutionSection';
import { deriveExecutionStatusFlags } from './execution-status-flags';
import { executePoll } from '../../hooks/execution-poll-loop';
import { readRestoredRun } from '../../hooks/execution-poll-verifier-completion';
import type { PollRefs } from '../../hooks/execution-poll-shared';
import type { ExecutionStreamState } from '../../hooks/execution-stream-types';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('./ExecutionBody', () => ({ ExecutionBody: () => null }));
vi.mock('./ExecutionCapabilityGuide', () => ({ ExecutionCapabilityGuide: () => null }));
vi.mock('../../hooks/useTaskPrAvailability', () => ({
  useTaskPrAvailability: () => 'unavailable',
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const awaitingCi = {
  executionStatus: 'completed',
  executionId: 5,
  sessionMode: 'workflow-verifier',
  taskStatus: 'in-progress',
  workflowStatus: 'verify_done',
  verifyStages: [
    {
      stage: 'pr_creation',
      stageRunId: 'pr-1',
      startedAt: '2026-12-08T00:00:00.000Z',
      result: 'passed',
      durationMs: 2000,
      reason: null,
    },
  ],
  verifyCompletion: { executionId: 5, state: 'done', live: false, readable: true, stop: null },
};
const merged = { ...awaitingCi, taskStatus: 'done', workflowStatus: 'completed' };

function makePoller() {
  let state: ExecutionStreamState = {
    isConnected: true,
    isRunning: true,
    logs: [],
    status: 'running',
    error: null,
    result: null,
  };
  const ref = <T,>(current: T) => ({ current });
  const refs: PollRefs = {
    lastProcessedStatusRef: ref<string | null>(null),
    hasAddedFinalLogRef: ref(false),
    lastProcessedQuestionRef: ref<string | null>(null),
    responseGraceUntilRef: ref(0),
    clearedQuestionRef: ref<string | null>(null),
    terminalStatusGraceUntilRef: ref(0),
    lastExecutionIdRef: ref<number | null>(null),
  };
  const cursor = ref(0);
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
  return { poll, stop, state: () => state };
}

/** Renders the section from the poller's state, deriving flags as the panel does. */
function renderSection(state: ExecutionStreamState) {
  const flags = deriveExecutionStatusFlags({
    pollingStatus: state.status,
    sseStatus: 'idle',
    pollingWaitingForInput: false,
    pollingError: null,
    sseError: null,
    executionError: null,
    executionResult: null,
    isExecuting: true,
    isPollingRunning: state.isRunning,
    isSseRunning: false,
    isParallelExecutionRunning: false,
    isRestoredTerminal: false,
    logsLength: state.logs.length,
  });
  const props = {
    taskId: 1854,
    ...flags,
    isExecuting: true,
    hasSubtasks: false,
    logs: state.logs,
    showLogs: true,
    logViewerStatus: 'running',
    isStopping: false,
    stopNotice: null,
  } as unknown as ExecutionSectionProps;
  return render(<ExecutionSection {...props} />);
}

const stopButton = () => screen.queryByRole('button', { name: 'stopAria' });

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

describe('execution panel while CI runs', () => {
  it('CI 待ちは completed になり追従を続ける', async () => {
    const h = makePoller();
    await h.poll(awaitingCi);
    await h.poll(awaitingCi);

    expect(h.state().status).toBe('completed');
    expect(h.stop).not.toHaveBeenCalled();
    renderSection(h.state());
    expect(stopButton()).toBeNull();
  });

  it('CI 修正の次の実行は拾って停止ボタンを戻す', async () => {
    const h = makePoller();
    await h.poll(awaitingCi);
    await h.poll({
      executionStatus: 'running',
      executionId: 6,
      sessionMode: 'workflow-implementer',
      taskStatus: 'in-progress',
    });

    renderSection(h.state());
    expect(stopButton()).not.toBeNull();
  });

  it('マージ後は完了して追従を止める', async () => {
    const h = makePoller();
    await h.poll(awaitingCi);
    await h.poll(merged);

    expect(h.state().status).toBe('completed');
    expect(h.stop).toHaveBeenCalled();
  });

  it.each([
    ['PR の記録が無い', { verifyStages: [] }],
    ['判定が検査中', { verifyCompletion: { ...awaitingCi.verifyCompletion, state: 'checking' } }],
    ['差し戻し後', { workflowStatus: 'in_progress' }],
  ])('%s なら従来どおり実行中のまま', async (_name, override) => {
    const h = makePoller();
    await h.poll({ ...awaitingCi, ...override });

    expect(h.state().status).toBe('running');
    renderSection(h.state());
    expect(stopButton()).not.toBeNull();
  });

  it('CI 待ちの復元は実行中にしない', () => {
    expect(readRestoredRun(awaitingCi)).toEqual({ status: 'completed', isStillAdvancing: false });
  });
});
