/**
 * rework-report
 *
 * Counts post-merge rework (strict: a Revert; wide: strict plus a later fix
 * touching the task's product files) from git history only. Reads nothing but
 * git: no database, no GitHub API, no network, and it feeds no gate.
 *
 * Usage (from the repository root):
 *   bun run rapitas-backend/scripts/analysis/rework/rework-report.ts \
 *     --as-of 2026-12-22 [--days 14] [--ref origin/develop] [--repo .] [--json]
 */
import { assignEntries, classify, isProductFile } from './rework-classify';
import { blameFixHunks } from './rework-git-blame';
import { classifyLines } from './rework-line';
import { changedFiles, loadCommits } from './rework-git';
import { DEFAULT_REWORK_DAYS, type ReworkCount, type ReworkReport } from './rework-types';

const DEFAULT_REF = 'origin/develop';

interface Args {
  asOf: string;
  asOfEpoch: number;
  days: number;
  ref: string;
  repo: string;
  json: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const value = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const next = argv[i + 1];
    // A flag with no value (or followed by another flag) must not fall back to a default.
    if (next === undefined || next.startsWith('--')) throw new UsageError(`${name} needs a value`);
    return next;
  };
  const asOf = value('--as-of');
  const match = asOf ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOf) : null;
  const ms = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : NaN;
  // Round-trip catches 2026-02-31, which Date.UTC would roll into March.
  if (!asOf || Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== asOf) {
    throw new UsageError('--as-of <YYYY-MM-DD> is required and must be a real date');
  }
  const rawDays = value('--days');
  const days = rawDays === undefined ? DEFAULT_REWORK_DAYS : Number(rawDays);
  if (!/^\d+$/.test(rawDays ?? '0') || !Number.isSafeInteger(days) || days < 1) {
    throw new UsageError('--days must be a positive integer');
  }
  return {
    asOf,
    asOfEpoch: ms / 1000,
    days,
    ref: value('--ref') ?? DEFAULT_REF,
    repo: value('--repo') ?? process.cwd(),
    json: argv.includes('--json'),
  };
}

function pct(c: ReworkCount): string {
  return c.rate === null ? 'n/a' : `${(c.rate * 100).toFixed(1)}%`;
}

function render(r: ReworkReport): string {
  const lines = [
    `# Post-merge rework (as-of ${r.asOf}, window ${r.days} days, ref ${r.ref})`,
    '',
    `- denominator: ${r.denominator}`,
    `- strict rework: ${r.strict.count} (${pct(r.strict)})`,
    `- line rework: ${r.line.count} (${pct(r.line)})`,
    `- wide rework: ${r.wide.count} (${pct(r.wide)})`,
    `- blame failures: ${r.blameFailures}`,
    `- observing (younger than ${r.days} days): ${r.observing}`,
    `- excluded (task id unreadable): ${r.excluded}`,
    '',
    '## Tasks judged as rework',
  ];
  if (r.tasks.length === 0) lines.push('', '(none)');
  for (const t of r.tasks) {
    lines.push(
      '',
      `- t${t.taskId} PR #${t.pr} merge ${t.mergeHash} [${t.strict ? 'strict+wide' : 'wide only'}]`,
      ...t.revertHashes.map((h) => `  - revert ${h}`),
      ...t.fixHashes.map((h) => `  - fix ${h}`),
    );
  }
  lines.push('', '## Tasks judged as line-level rework');
  if (r.lineTasks.length === 0) lines.push('', '(none)');
  for (const t of r.lineTasks) {
    lines.push('', `- t${t.taskId} PR #${t.pr} merge ${t.mergeHash}`);
    for (const e of t.evidence) {
      const ranges = e.ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(',');
      lines.push(`  - fix ${e.fixHash} ${e.path}:${ranges}`);
    }
  }
  lines.push(
    '',
    'Limits: a Revert is matched only by the "This reverts commit <hash>" line, so squash/rebase',
    'or hand-written reverts are not detected.',
    '',
  );
  return lines.join('\n');
}

/**
 * Runs the report without touching process state.
 *
 * @param argv - Arguments after the script name / 引数
 * @returns Exit code (0 ok, 1 git failure, 2 bad arguments) and streams; stdout is empty on failure / 終了コードと出力
 */
export function run(argv: string[]): { code: number; stdout: string; stderr: string } {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: 2, stdout: '', stderr: `rework report: ${message}\n` };
  }
  try {
    // NOTE: The tip comes from the same git log call as the commits; a separate rev-parse could see a moved ref.
    const commits = loadCommits(args.repo, args.ref);
    const cache = new Map<string, string[]>();
    const result = classify({
      entries: assignEntries(commits, commits[0]?.hash ?? ''),
      asOfEpoch: args.asOfEpoch,
      days: args.days,
      filesOf: (c) => {
        let files = cache.get(c.hash);
        if (!files) {
          files = changedFiles(args.repo, c);
          cache.set(c.hash, files);
        }
        return files;
      },
    });
    const entries = assignEntries(commits, commits[0]?.hash ?? '');
    const lineResult = classifyLines({
      commits,
      entries,
      asOfEpoch: args.asOfEpoch,
      days: args.days,
      blameOf: (fix) => blameFixHunks(args.repo, fix, isProductFile),
    });
    const report: ReworkReport = {
      asOf: args.asOf,
      days: args.days,
      ref: args.ref,
      ...result,
      ...lineResult,
    };
    return {
      code: 0,
      stdout: args.json ? `${JSON.stringify(report, null, 2)}\n` : render(report),
      stderr: '',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: 1, stdout: '', stderr: `rework report failed: ${message}\n` };
  }
}

if (import.meta.main) {
  const result = run(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
