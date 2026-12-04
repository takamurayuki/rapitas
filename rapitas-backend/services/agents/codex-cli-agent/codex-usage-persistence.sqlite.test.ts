/**
 * codex-usage-persistence.sqlite.test
 *
 * Streams recorded Codex `turn.completed` lines through processJsonEvent,
 * buildCloseResult and the real saveExecutionResult against a real SQLite
 * database, then reads the AgentExecution token columns back.
 */
import { describe, test, expect, afterAll } from 'bun:test';
import { createInitialWaitingState } from '../question-detection';
import {
  db,
  seed,
  disposeHarness,
} from '../../workflow/code-change-record/code-change-record.test-harness';
import { saveExecutionResult } from '../orchestrator/execution-persistence';
import { processJsonEvent } from './json-event-handler';
import { buildCloseResult } from './process-runner-close-result';
import type { ProcessRunnerState, ProcessRunnerCallbacks } from './process-runner';
import type { CodexCliAgentConfig } from './types';

afterAll(disposeHarness);

const config = { model: 'gpt-6-astra' } as CodexCliAgentConfig;
const callbacks = {
  emitOutput: () => {},
  onSessionId: () => {},
  onStatusChange: () => {},
  onQuestionDetected: () => {},
  emitQuestionDetected: () => {},
  logPrefix: '[t]',
} as unknown as ProcessRunnerCallbacks;

function makeState(): ProcessRunnerState {
  return {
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
}

/** Run recorded lines to a saved AgentExecution row and return that row. */
async function runAndSave(lines: string[]) {
  const { id, sessionId } = await seed();
  const state = makeState();
  for (const line of lines) {
    processJsonEvent(JSON.parse(line), state, callbacks, config, '[t]');
  }
  const result = buildCloseResult(
    0,
    state,
    config,
    Date.now() - 10,
    () => [],
    () => [],
  );
  const noop = new Proxy({}, { get: () => () => {} }) as never;
  const before = await db.agentExecution.findUniqueOrThrow({ where: { id } });
  const exec = { status: 'running', output: state.outputBuffer };
  await saveExecutionResult(db as never, id, sessionId, exec as never, result, noop, before);
  return db.agentExecution.findUniqueOrThrow({ where: { id } });
}

const TURN = (i: number, c: number, o: number) =>
  JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o },
  });

describe('Codex usage reaches AgentExecution', () => {
  test('two recorded turns are summed into the three token columns', async () => {
    const row = await runAndSave([TURN(1000, 400, 50), TURN(200, 100, 7)]);
    expect(row.status).toBe('completed');
    expect(row.inputTokens).toBe(700);
    expect(row.cacheReadInputTokens).toBe(500);
    expect(row.outputTokens).toBe(57);
  });

  test('no usage or malformed usage completes with 0 tokens', async () => {
    const row = await runAndSave([
      JSON.stringify({ type: 'turn.completed' }),
      JSON.stringify({ type: 'turn.completed', usage: 'oops' }),
      JSON.stringify({ type: 'turn.completed', usage: [1, 2] }),
    ]);
    expect(row.status).toBe('completed');
    expect(row.inputTokens).toBe(0);
    expect(row.cacheReadInputTokens).toBe(0);
    expect(row.outputTokens).toBe(0);
  });
});
