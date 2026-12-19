/**
 * output-parser-handlers — tool_result size and tool name (task 2072).
 */
import { describe, expect, test } from 'bun:test';
import { processLine, type ToolInfo } from './output-parser-handlers';

const CONFIG = { timeoutSeconds: 300 };

type Result = { toolName?: string; chars?: number; isError: boolean };

/** Feed lines through one parser state and collect every tool result. */
function run(...messages: unknown[]): Result[] {
  const activeTools = new Map<string, ToolInfo>();
  const results: Result[] = [];
  for (const message of messages) {
    processLine(JSON.stringify(message), activeTools, CONFIG, (m) => {
      if (m.type === 'user-message') results.push(...(m.toolResults as Result[]));
    });
  }
  return results;
}

const use = (id: string, name: string, input: unknown = {}) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id: string, content?: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] },
});

describe('processLine — tool_result size', () => {
  test('counts string content', () => {
    // UTF-16 units: 3 Japanese characters and one surrogate pair.
    const [r] = run(use('a', 'Read'), result('a', 'あいう😀'));
    expect(r).toMatchObject({ toolName: 'Read', chars: 5 });
  });

  test('sums only text blocks', () => {
    const [r] = run(
      use('a', 'Bash'),
      result('a', [
        { type: 'text', text: 'abc' },
        { type: 'image', source: { data: 'x'.repeat(100) } },
        { type: 'text', text: 'de' },
      ]),
    );
    expect(r).toMatchObject({ toolName: 'Bash', chars: 5 });
  });

  test('counts error and empty results', () => {
    const results = run(
      use('a', 'Bash'),
      result('a', 'boom', { is_error: true }),
      use('b', 'Read'),
      result('b', ''),
      use('c', 'Read'),
      result('c'),
      use('d', 'Read'),
      result('d', null),
    );
    expect(results.map((r) => r.chars)).toEqual([4, 0, 0, 0]);
    expect(results[0].isError).toBe(true);
  });

  test('measures a re-sent result once', () => {
    const results = run(
      use('a', 'Read'),
      result('a', 'abc'),
      result('a', 'abc'),
      result('never-seen', 'de'),
      result('never-seen', 'de'),
    );
    expect(results.map((r) => r.chars)).toEqual([3, undefined, 2, undefined]);
  });

  test('names AskUserQuestion and unknown tools', () => {
    const results = run(
      use('q', 'AskUserQuestion', { questions: [{ question: 'ok?' }] }),
      result('q', 'yes'),
      result('never-seen', 'abc'),
    );
    expect(results.map((r) => r.toolName)).toEqual(['AskUserQuestion', 'unknown']);
  });
});
