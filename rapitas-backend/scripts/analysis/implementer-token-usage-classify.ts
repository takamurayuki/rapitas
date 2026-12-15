/**
 * Implementer Token Usage Classification
 *
 * Pure parsing of the tool lines in execution logs and classification of what a
 * heavy run spent its calls on. Command text is only counted, never returned in
 * a report. No I/O.
 */
import type { ToolProfileCounts } from './implementer-token-usage-aggregate';

export interface LogEntry {
  sequenceNumber: number;
  logChunk: string;
}

export interface ToolCall {
  tool: string;
  info: string;
}

/** Counts of one run; null means unrecorded. */
export interface RunClassification {
  source: '記録とログ' | 'ログ' | 'なし';
  repeatReads: number | null;
  testRepeats: number | null;
  searches: number | null;
  /** Commands that read a file; for reference, not part of `primary`. */
  shellReads: number | null;
  primary: '読み直し' | 'テスト' | '調べ直し' | 'その他' | '未記録';
}

const TOOL_LINE = /^\[Tool: ([^\]]+)\] ?(.*)$/;
// Codex writes its shell commands in this form instead of `[Tool: Bash]`.
const CODEX_LINE = /^\[Command\] (.*)$/;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const TEST_COMMAND =
  /\bbun test\b|\bvitest\b|\bpnpm test\b|\bnode --test\b|\bcargo test\b|\bplaywright test\b|run-checked/;
const SEARCH_COMMAND = /(^|[\s|;&(])(rg|grep)\s/;
// At the start of a command segment only: `| head` filters output, `cat >` writes.
const SHELL_READ = /(^(\$ )?|;\s*|&&\s*)(cat(?!\s*>)|sed -n|head|tail)\s/;

/**
 * Extract tool calls from log entries.
 *
 * @param entries - Log chunks in any order / 順不同のログ
 * @returns Calls in log order / ログ順の呼び出し
 */
export function parseToolLines(entries: readonly LogEntry[]): ToolCall[] {
  // NOTE: A line may be split across chunks, so join before splitting.
  const text = [...entries]
    .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
    .map((e) => e.logChunk)
    .join('');
  return text.split(/\r?\n/).flatMap((line) => {
    const tool = TOOL_LINE.exec(line);
    if (tool) return [{ tool: tool[1], info: tool[2] }];
    const command = CODEX_LINE.exec(line);
    return command ? [{ tool: 'Bash', info: command[1] }] : [];
  });
}

/**
 * Classify one run from its tool record and log lines.
 *
 * @param run - Executor, record counts and log calls / 実行役・記録・ログの呼び出し
 * @returns Counts, their source and the main cause / 件数と出所と主因
 */
export function classifyRun(run: {
  agentType: string | null;
  toolProfile: ToolProfileCounts | null;
  calls: readonly ToolCall[];
}): RunClassification {
  const { agentType, toolProfile, calls } = run;
  const hasLog = calls.length > 0;
  if (!toolProfile && !hasLog) {
    return {
      source: 'なし',
      repeatReads: null,
      testRepeats: null,
      searches: null,
      shellReads: null,
      primary: '未記録',
    };
  }
  const commands = calls.filter((c) => SHELL_TOOLS.has(c.tool)).map((c) => c.info);
  const reads = calls.filter((c) => c.tool === 'Read' && c.info).map((c) => c.info);
  const testRuns = commands.filter((c) => TEST_COMMAND.test(c)).length;
  const commandSearches = commands.filter((c) => SEARCH_COMMAND.test(c)).length;
  const toolSearches = toolProfile
    ? toolProfile.byCategory.search
    : calls.filter((c) => c.tool === 'Grep' || c.tool === 'Glob').length;

  // NOTE: codex reads files through shell commands, which are not counted here.
  let repeatReads: number | null = null;
  if (agentType !== 'codex') {
    repeatReads = toolProfile ? toolProfile.repeatReads : reads.length - new Set(reads).size;
  }
  // Without log lines the command text is unknown, unless no command ran at all.
  let testRepeats: number | null = toolProfile?.byCategory.command === 0 ? 0 : null;
  if (hasLog) testRepeats = Math.max(0, testRuns - 1);
  const searches = toolSearches + commandSearches;

  const ranked = [
    { name: '読み直し' as const, count: repeatReads ?? 0 },
    { name: 'テスト' as const, count: testRepeats ?? 0 },
    { name: '調べ直し' as const, count: searches },
  ];
  // Ties keep the order above.
  const best = ranked.reduce((a, b) => (b.count > a.count ? b : a));
  return {
    source: toolProfile ? '記録とログ' : 'ログ',
    repeatReads,
    testRepeats,
    searches,
    shellReads: hasLog ? commands.filter((c) => SHELL_READ.test(c)).length : null,
    primary: best.count > 0 ? best.name : 'その他',
  };
}

/**
 * Upper estimate of the cache reads behind each category:
 * avoidable calls x the run's cache reads / the run's turns.
 *
 * @param runs - Classified heavy runs / 分類済みの実行
 * @returns Calls and tokens per category, and runs left out / 区分ごとの回数と量
 */
export function estimateSavings(
  runs: ReadonlyArray<{
    cacheSelected: number | null;
    turns: number | null;
    repeatReads: number | null;
    testRepeats: number | null;
    searches: number | null;
    shellReads: number | null;
  }>,
) {
  const result = {
    repeatReads: { calls: 0, tokens: 0 },
    testRepeats: { calls: 0, tokens: 0 },
    searches: { calls: 0, tokens: 0 },
    shellReads: { calls: 0, tokens: 0 },
    runsWithoutTurns: 0,
  };
  for (const run of runs) {
    if (!run.turns) {
      result.runsWithoutTurns += 1;
      continue;
    }
    for (const key of ['repeatReads', 'testRepeats', 'searches', 'shellReads'] as const) {
      // NOTE: Parallel calls can exceed the turns; capping keeps one run below its own total.
      const calls = Math.min(run[key] ?? 0, run.turns);
      result[key].calls += calls;
      result[key].tokens += (calls * (run.cacheSelected ?? 0)) / run.turns;
    }
  }
  return result;
}
