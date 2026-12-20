/**
 * Codex command output size reaches the tool-usage listener (task 2072).
 */
import { describe, expect, mock, test } from 'bun:test';
import type { ProcessRunnerCallbacks, ProcessRunnerState } from './process-runner';

/** Events the mocked runner replays through the real JSON handler. */
let replay: Record<string, unknown>[] = [];
mock.module('./process-runner', () => ({
  spawnCodexProcess: async (
    config: never,
    _workDir: string,
    _prompt: string,
    state: ProcessRunnerState,
    callbacks: ProcessRunnerCallbacks,
  ) => {
    for (const event of replay) processJsonEvent(event, state, callbacks, config, '[test]');
    return { success: true, output: state.outputBuffer, executionTimeMs: 1 };
  },
}));

const { processJsonEvent } = await import('./json-event-handler');
const { CodexCliAgent } = await import('./index');
const { createStdoutLineHandler } = await import('./stdout-line-handler');
const { setToolResultListener } = await import('../tool-usage-log');

const completed = (id: string, extra: Record<string, unknown>) => ({
  type: 'item.completed',
  item: { id, type: 'command_execution', command: 'ls', exit_code: 0, ...extra },
});

/** Feed events to the handler and collect the reported sizes. */
function report(...events: Record<string, unknown>[]) {
  const seen: [string, number][] = [];
  const state = {
    activeCodexCommands: new Map(),
    seenAgentMessageIds: new Set<string>(),
    outputBuffer: '',
  } as unknown as ProcessRunnerState;
  const callbacks = {
    emitOutput: () => {},
    onToolResult: (name: string, chars: number) => seen.push([name, chars]),
  } as unknown as ProcessRunnerCallbacks;
  for (const event of events) processJsonEvent(event, state, callbacks, {}, '[test]');
  return seen;
}

describe('codex tool usage', () => {
  test('reports aggregated_output length as Bash', () => {
    expect(report(completed('1', { aggregated_output: 'abcde' }))).toEqual([['Bash', 5]]);
    expect(report(completed('1', { aggregated_output: '', exit_code: 1 }))).toEqual([['Bash', 0]]);
  });

  test('reports nothing without aggregated_output', () => {
    expect(report(completed('1', {}))).toEqual([]);
    expect(
      report({ type: 'item.completed', item: { id: '2', type: 'agent_message', text: 'hi' } }),
    ).toEqual([]);
  });

  test('counts a re-sent item once', () => {
    const event = completed('1', { aggregated_output: 'abc' });
    expect(report(event, event)).toEqual([['Bash', 3]]);
  });

  test('a stdout line of the runner reaches onToolResult', () => {
    const seen: [string, number][] = [];
    const state = {
      activeCodexCommands: new Map(),
      seenAgentMessageIds: new Set<string>(),
      outputBuffer: '',
    } as unknown as ProcessRunnerState;
    const parseLine = createStdoutLineHandler({}, state, {
      logPrefix: '[test]',
      emitOutput: () => {},
      onToolResult: (name: string, chars: number) => seen.push([name, chars]),
    } as unknown as ProcessRunnerCallbacks);
    parseLine(JSON.stringify(completed('1', { aggregated_output: 'abcdef' })));
    expect(seen).toEqual([['Bash', 6]]);
  });

  test('codex agent wiring reaches the listener', async () => {
    const agent = new CodexCliAgent('codex-1', 'codex', {});
    // The availability probe spawns the real CLI.
    (agent as unknown as { getAvailabilityError: () => Promise<null> }).getAvailabilityError =
      async () => null;
    const seen: [string, number][] = [];
    setToolResultListener(agent, (name, chars) => seen.push([name, chars]));
    replay = [completed('1', { aggregated_output: 'abcd' })];
    await agent.execute({ id: 1, title: 't', workingDirectory: process.cwd() });
    expect(seen).toEqual([['Bash', 4]]);
  });
});
