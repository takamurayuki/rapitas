/**
 * Tests for tool-line parsing and top-run classification (task 1717).
 */
import { describe, expect, test } from 'bun:test';
import { classifyRun, estimateSavings, parseToolLines } from './implementer-token-usage-classify';
import type { ToolProfileCounts } from './implementer-token-usage-aggregate';

/** Log entries whose chunks are cut at arbitrary points. */
function chunks(...parts: string[]) {
  return parts.map((logChunk, i) => ({ sequenceNumber: i, logChunk }));
}

function profile(over: Partial<ToolProfileCounts> = {}): ToolProfileCounts {
  return {
    total: 5,
    byCategory: { read: 3, search: 1, command: 1, edit: 0, other: 0 },
    totalReads: 3,
    distinctFiles: 1,
    repeatReads: 2,
    identicalRepeatReads: 0,
    truncated: false,
    corruptLines: 0,
    ...over,
  };
}

const LOG = chunks(
  '\n[Tool: Read] -> a.ts\n[Tool Done: Read] (0.1s)\n[Tool: Read] -> a.ts\n',
  '[Tool: Bash] $ bun te',
  'st --isolate a.test.ts\n[Tool: PowerShell] pnpm test\n',
  '[Tool: Bash] $ git status; rg foo src\n[Tool: Grep] pattern: foo\n[Tool: Glob] pattern: *.ts\n',
);

describe('parseToolLines', () => {
  test('joins chunks in sequence order before splitting lines', () => {
    const calls = parseToolLines([...LOG].reverse());
    expect(calls.map((c) => c.tool)).toEqual([
      'Read',
      'Read',
      'Bash',
      'PowerShell',
      'Bash',
      'Grep',
      'Glob',
    ]);
    expect(calls[2].info).toBe('$ bun test --isolate a.test.ts');
  });

  test('reads codex command lines and ignores their done lines', () => {
    const calls = parseToolLines(chunks('[Command] vitest run\r\n[Command Done: ok] (1s)\n'));
    expect(calls).toEqual([{ tool: 'Bash', info: 'vitest run' }]);
  });

  test('returns nothing for an empty log', () => {
    expect(parseToolLines([])).toEqual([]);
  });
});

describe('classifyRun', () => {
  test('classifies from the log alone', () => {
    const result = classifyRun({
      agentType: 'claude-code',
      toolProfile: null,
      calls: parseToolLines(LOG),
    });
    expect(result).toEqual({
      source: 'ログ',
      repeatReads: 1,
      testRepeats: 1,
      searches: 3,
      shellReads: 0,
      primary: '調べ直し',
    });
  });

  test('counts commands that read files through the shell, not pipes or writes', () => {
    const calls = parseToolLines(
      chunks(
        '[Tool: Bash] $ cat a.ts\n[Tool: Bash] $ cd x && sed -n 1,9p a.ts\n',
        "[Tool: Bash] $ git log | head -3\n[Tool: Bash] $ cat > a.ts <<'EOF'\n",
        '[Command] head -20 a.ts\n',
      ),
    );
    const result = classifyRun({ agentType: 'claude-code', toolProfile: null, calls });
    expect(result.shellReads).toBe(3);
  });

  test('prefers the record for reads and searches and adds log commands', () => {
    const result = classifyRun({
      agentType: 'claude-code',
      toolProfile: profile(),
      calls: parseToolLines(LOG),
    });
    expect(result).toMatchObject({ source: '記録とログ', repeatReads: 2, searches: 2 });
    expect(result.primary).toBe('読み直し');
  });

  test('reports every count as unrecorded without a record or tool lines', () => {
    expect(classifyRun({ agentType: 'claude-code', toolProfile: null, calls: [] })).toEqual({
      source: 'なし',
      repeatReads: null,
      testRepeats: null,
      searches: null,
      shellReads: null,
      primary: '未記録',
    });
  });

  test('does not count test repeats from a record that ran commands but has no log', () => {
    const result = classifyRun({ agentType: 'claude-code', toolProfile: profile(), calls: [] });
    expect(result.testRepeats).toBeNull();
    expect(result.searches).toBe(1);
  });

  test('leaves codex rereads unrecorded', () => {
    const calls = parseToolLines(chunks('[Command] bun test a\n[Command] bun test a\n'));
    const result = classifyRun({ agentType: 'codex', toolProfile: null, calls });
    expect(result).toMatchObject({ repeatReads: null, testRepeats: 1, primary: 'テスト' });
  });

  test('falls back to other when every count is zero', () => {
    const calls = parseToolLines(chunks('[Tool: Edit] -> a.ts\n'));
    expect(classifyRun({ agentType: 'claude-code', toolProfile: null, calls }).primary).toBe(
      'その他',
    );
  });
});

describe('estimateSavings', () => {
  test('uses count times reads divided by turns and caps the count at the turns', () => {
    const result = estimateSavings([
      {
        cacheSelected: 1000,
        turns: 10,
        repeatReads: 2,
        testRepeats: 0,
        searches: 40,
        shellReads: 3,
      },
      {
        cacheSelected: 500,
        turns: null,
        repeatReads: 3,
        testRepeats: null,
        searches: 1,
        shellReads: 1,
      },
    ]);
    expect(result).toEqual({
      repeatReads: { calls: 2, tokens: 200 },
      testRepeats: { calls: 0, tokens: 0 },
      searches: { calls: 10, tokens: 1000 },
      shellReads: { calls: 3, tokens: 300 },
      runsWithoutTurns: 1,
    });
  });

  test('returns zeros for no runs', () => {
    expect(estimateSavings([]).runsWithoutTurns).toBe(0);
  });
});
