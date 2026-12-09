import { describe, expect, mock, test } from 'bun:test';
import { createInitialWaitingState } from '../../services/agents/question-detection';
import type {
  ProcessRunnerCallbacks,
  ProcessRunnerState,
} from '../../services/agents/codex-cli-agent/process-runner';

mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

const { processJsonEvent } =
  await import('../../services/agents/codex-cli-agent/json-event-handler');

function createHarness() {
  const emitted: string[] = [];
  const sessionIds: string[] = [];
  const state: ProcessRunnerState = {
    process: null,
    outputBuffer: '',
    errorBuffer: '',
    lineBuffer: '',
    detectedQuestion: createInitialWaitingState(),
    activeTools: new Map(),
    codexSessionId: null,
    actualModel: null,
    status: 'running',
    turnFailed: false,
    turnFailureMessage: null,
    activeCodexCommands: new Map(),
    seenAgentMessageIds: new Set(),
  };
  const callbacks: ProcessRunnerCallbacks = {
    emitOutput: (text) => emitted.push(text),
    emitQuestionDetected: () => {},
    onSessionId: (sessionId) => sessionIds.push(sessionId),
    onQuestionDetected: () => {},
    onStatusChange: (status) => {
      state.status = status;
    },
    logPrefix: '[Codex]',
  };

  return { state, callbacks, emitted, sessionIds };
}

describe('codex json-event-handler', () => {
  test('captures Codex 0.125 thread.started as resumable session id', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'thread.started', thread_id: '019ddcde-c04a-7b60-923a-fed5acf26038' },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.codexSessionId).toBe('019ddcde-c04a-7b60-923a-fed5acf26038');
    expect(h.sessionIds).toEqual(['019ddcde-c04a-7b60-923a-fed5acf26038']);
    expect(h.emitted).toEqual([]);
  });

  test('emits current Codex error events to the live output buffer', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'error', message: 'stream disconnected before completion' },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Error] stream disconnected before completion');
    expect(h.emitted.join('')).toContain('[Error] stream disconnected before completion');
  });

  test('emits turn.failed without pre-resolving runner status', () => {
    const h = createHarness();

    processJsonEvent(
      {
        type: 'turn.failed',
        error: { message: 'thread/start failed' },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Result: failed]');
    expect(h.state.outputBuffer).toContain('thread/start failed');
    expect(h.state.status).toBe('running');
    expect(h.state.turnFailed).toBe(true);
    expect(h.state.turnFailureMessage).toBe('thread/start failed');
  });

  test('a second turn.failed does not overwrite the first failure message', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'turn.failed', error: { message: 'first failure' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );
    processJsonEvent(
      { type: 'turn.failed', error: { message: 'second failure' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.turnFailed).toBe(true);
    expect(h.state.turnFailureMessage).toBe('first failure');
  });

  test('item.completed with agent_message text appends it to the output buffer', () => {
    const h = createHarness();

    processJsonEvent(
      {
        type: 'item.completed',
        item: { type: 'agent_message', text: '最終回答のテキストです' },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('最終回答のテキストです');
    expect(h.emitted.join('')).toContain('最終回答のテキストです');
  });

  test('item.started for an unrecognized item.type is ignored without throwing or producing output', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'item.started', item: { type: 'reasoning' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toBe('');
    expect(h.emitted).toEqual([]);
  });

  test('item.updated is always a full no-op regardless of item.type', () => {
    const h = createHarness();
    h.state.activeCodexCommands.set('cmd-1', { command: 'ls -la', startedAt: Date.now() });

    processJsonEvent(
      { type: 'item.updated', item: { type: 'command_execution', id: 'cmd-1' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toBe('');
    expect(h.emitted).toEqual([]);
    expect(h.state.activeCodexCommands.has('cmd-1')).toBe(true);
  });

  test('item.completed with an unrecognized item.type produces no display output', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'item.completed', item: { type: 'reasoning', text: 'internal thought' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toBe('');
    expect(h.emitted).toEqual([]);
  });

  test('item.started with command_execution registers the command and shows a start line', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'item.started', item: { type: 'command_execution', id: 'cmd-1', command: 'ls -la' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Command] ls -la\n');
    expect(h.state.activeCodexCommands.get('cmd-1')).toMatchObject({ command: 'ls -la' });
  });

  test('item.completed with command_execution and exit_code 0 shows a success line and clears the Map', () => {
    const h = createHarness();
    h.state.activeCodexCommands.set('cmd-1', { command: 'ls -la', startedAt: Date.now() });

    processJsonEvent(
      {
        type: 'item.completed',
        item: { type: 'command_execution', id: 'cmd-1', command: 'ls -la', exit_code: 0 },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    // 2026-11-21: same shape as Claude Code's `[Tool Done: Bash] (3.8s)`; the
    // command was already shown on the start line.
    expect(h.state.outputBuffer).toMatch(/\[Tool Done: Bash\] \(\d+\.\ds\)\n/);
    expect(h.state.outputBuffer).not.toContain('Command Done');
    expect(h.state.outputBuffer.split('ls -la').length - 1).toBe(0);
    expect(h.state.activeCodexCommands.has('cmd-1')).toBe(false);
  });

  test('item.completed with command_execution and a non-zero exit_code shows a failed line without affecting turnFailed', () => {
    const h = createHarness();
    h.state.activeCodexCommands.set('cmd-1', { command: 'npm test', startedAt: Date.now() });

    processJsonEvent(
      {
        type: 'item.completed',
        item: { type: 'command_execution', id: 'cmd-1', command: 'npm test', exit_code: 1 },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toMatch(/\[Tool Error: Bash\] \(\d+\.\ds, exit 1\)\n/);
    expect(h.state.turnFailed).toBe(false);
  });

  test('item.completed with command_execution missing exit_code falls back to item.status', () => {
    const h = createHarness();

    processJsonEvent(
      {
        type: 'item.completed',
        item: { type: 'command_execution', id: 'cmd-2', command: 'git status', status: 'failed' },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Tool Error: Bash] (failed)');
  });

  test('a second item.completed(agent_message) with the same id is skipped, not appended again', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: '回答A' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );
    processJsonEvent(
      { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: '回答A' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer.match(/回答A/g)?.length).toBe(1);
    expect(h.emitted.filter((t) => t.includes('回答A')).length).toBe(1);
  });

  test('item.completed(agent_message) with different ids are both appended', () => {
    const h = createHarness();

    processJsonEvent(
      { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: '回答A' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );
    processJsonEvent(
      { type: 'item.completed', item: { id: 'msg-2', type: 'agent_message', text: '回答B' } },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('回答A');
    expect(h.state.outputBuffer).toContain('回答B');
  });

  test('item.completed with command_execution failure appends the aggregated_output tail to the output buffer', () => {
    const h = createHarness();

    processJsonEvent(
      {
        type: 'item.completed',
        item: {
          id: 'cmd-1',
          type: 'command_execution',
          command: 'npm test',
          exit_code: 1,
          aggregated_output: 'FAIL src/foo.test.ts\n1 failing\n',
        },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Tool Error: Bash]');
    expect(h.state.outputBuffer).toContain('FAIL src/foo.test.ts');
    expect(h.state.outputBuffer).toContain('1 failing');
  });

  test('item.completed with command_execution success does not append aggregated_output to the output buffer', () => {
    const h = createHarness();

    processJsonEvent(
      {
        type: 'item.completed',
        item: {
          id: 'cmd-2',
          type: 'command_execution',
          command: 'echo ok',
          exit_code: 0,
          aggregated_output: 'ok\n',
        },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Tool Done: Bash]');
    expect(h.state.outputBuffer).not.toContain('ok\nok\n');
    expect(h.state.outputBuffer.endsWith('ok\n')).toBe(false);
  });

  test('a failed command_execution with aggregated_output longer than the tail limit is truncated to the tail', () => {
    const h = createHarness();
    const longOutput = 'x'.repeat(5000) + 'END_MARKER';

    processJsonEvent(
      {
        type: 'item.completed',
        item: {
          id: 'cmd-3',
          type: 'command_execution',
          command: 'build.sh',
          exit_code: 1,
          aggregated_output: longOutput,
        },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('END_MARKER');
    expect(h.state.outputBuffer.length).toBeLessThan(longOutput.length);
  });

  test('item.completed with command_execution and no matching item.started shows the exit code instead of a duration', () => {
    const h = createHarness();

    processJsonEvent(
      {
        type: 'item.completed',
        item: { type: 'command_execution', id: 'cmd-missing', command: 'echo hi', exit_code: 0 },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );

    expect(h.state.outputBuffer).toContain('[Tool Done: Bash] (exit 0)');
  });
});

describe('a failed command shows only the end of its output', () => {
  test('keeps the last lines, not a whole stack trace', () => {
    const h = createHarness();
    const lines = Array.from({ length: 40 }, (_, i) => `    at frame ${i}`);
    processJsonEvent(
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          id: 'cmd-9',
          command: 'node --test scripts/',
          exit_code: 1,
          aggregated_output: ['Error: Cannot find module', ...lines].join('\n'),
        },
      },
      h.state,
      h.callbacks,
      {},
      '[Codex]',
    );
    expect(h.state.outputBuffer).toContain('at frame 39');
    expect(h.state.outputBuffer).not.toContain('at frame 30\n');
    expect(h.state.outputBuffer.split('\n').filter((l) => l.includes('at frame')).length).toBe(5);
  });
});

// The log shows 「実行完了 - 187.1s」 for other CLIs; Codex reported no duration.
describe('a completed turn reports how long it ran', () => {
  const run = (events: Array<Record<string, unknown>>, clock: number[]) => {
    const h = createHarness();
    const realNow = Date.now;
    let i = 0;
    Date.now = () => clock[Math.min(i++, clock.length - 1)];
    try {
      for (const event of events) processJsonEvent(event, h.state, h.callbacks, {}, '[Codex]');
    } finally {
      Date.now = realNow;
    }
    return h.emitted.join('');
  };

  test('turn.started then turn.completed carries the elapsed seconds', () => {
    const out = run([{ type: 'turn.started' }, { type: 'turn.completed' }], [1_000, 188_100]);
    expect(out).toBe('\n[Result: completed (187.1s)]\n');
  });

  test('each turn is timed from its own start', () => {
    const out = run(
      [
        { type: 'turn.started' },
        { type: 'turn.completed' },
        { type: 'turn.started' },
        { type: 'turn.completed' },
      ],
      [0, 2_000, 10_000, 15_500],
    );
    expect(out).toBe('\n[Result: completed (2.0s)]\n\n[Result: completed (5.5s)]\n');
  });

  test('a turn.completed with no turn.started keeps the bare result', () => {
    expect(run([{ type: 'turn.completed' }], [5_000])).toBe('\n[Result: completed]\n');
  });
});
