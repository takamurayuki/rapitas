/**
 * verifier-reuse-table-section
 *
 * Renders the part of the verifier's first instruction that hands over the commands
 * the server-side self-verification actually ran and passed (name, command, count,
 * runId) and tells the verifier to cite that runId instead of running them again.
 * Not responsible for running the job, for the gate's pass/fail criteria, or for
 * reading the task's acceptance criteria: the same command on the same code gives the
 * same result, so no criterion needs to be interpreted.
 */
import type { CommandEvidence } from '../agents/verification/command-evidence';
import type { VerificationCheck } from '../agents/verification/verification-check-types';

/** The slice of a verification job record this section reads. / このセクションが読むジョブ記録 */
export interface ReuseJob {
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  unverifiable?: boolean;
  /** Code fingerprint when the job finished. / ジョブ終了時のコード指紋 */
  fingerprintAtFinish?: string | null;
  /** Code fingerprint when the table is built; set by the wrapper. / 表を作る時点の指紋 */
  currentFingerprint?: string | null;
  checks?: VerificationCheck[];
  /** Commands the job spawned, with the check that ran each. / ジョブが実行したコマンド */
  commands?: CommandEvidence[];
}

/** Checks that never decide the verdict, so they are never shown as "passed". */
const NON_DECIDING = new Set<string>(['scope', 'acceptance']);

/** Longest text shown in a cell; a longer one is not shown at all, never cut. */
const MAX_COMMAND_CHARS = 200;
/** A cap on rows: commands beyond it are simply not in the table, so the verifier runs them. */
const MAX_ROWS = 40;

interface Row {
  check: string;
  cwd: string;
  command: string;
  count: string;
}

interface Analysis {
  rows: Row[];
  notPassed: string[];
}

function isCleanPass(c: VerificationCheck): boolean {
  return (
    c.ran &&
    c.ok &&
    !c.advisory &&
    !c.unverifiable &&
    !c.indeterminate &&
    !c.notExecuted &&
    !c.noMeans &&
    (c.failedCount ?? 0) === 0 &&
    // NOTE: "passed 0" proves nothing, so the verifier is not told to rely on it.
    c.passedCount !== 0
  );
}

function countOf(c: VerificationCheck): string {
  return c.passedCount !== undefined ? `passed ${c.passedCount}` : `${c.errorCount} errors`;
}

/**
 * Whether a string can sit in a code span of a table cell exactly as it is. A command
 * that cannot is left out of the table (the verifier then runs it itself) rather than
 * shown changed: a changed text names a different command than the one that ran.
 */
function showsExactly(text: string): boolean {
  return (
    text.length > 0 &&
    text.length <= MAX_COMMAND_CHARS &&
    text === text.trim() &&
    !/[`|\u0000-\u001f\u007f]/.test(text)
  );
}

/** A command counts only if it ran to exit 0 under this check. */
function ranCleanFor(c: CommandEvidence, check: string): boolean {
  return c.check === check && c.status === 'exited' && c.exitCode === 0 && c.timedOut !== true;
}

/** One language-independent judgement: both languages render the same analysis. */
function analyze(job: ReuseJob): Analysis | null {
  if (job.status !== 'completed' || job.unverifiable === true) return null;
  // NOTE: the job's own flag is fixed when it finishes; code edited after that is only caught here.
  if (!job.fingerprintAtFinish || job.fingerprintAtFinish !== job.currentFingerprint) return null;
  const checks = (job.checks ?? []).filter((c) => !NON_DECIDING.has(c.name));
  const nonClean = checks.filter((c) => !c.advisory && !isCleanPass(c));
  // NOTE: a not-run row of a name still blocks it: one row passing does not prove the whole check.
  const blocked = new Set(nonClean.map((c) => c.name));
  const notPassed = [...new Set(nonClean.filter((c) => c.ran).map((c) => c.name))];
  const rows: Row[] = [];
  const seenChecks = new Set<string>();
  for (const c of checks) {
    if (!isCleanPass(c) || blocked.has(c.name) || seenChecks.has(c.name)) continue;
    seenChecks.add(c.name);
    const seen = new Set<string>();
    for (const evidence of job.commands ?? []) {
      if (!ranCleanFor(evidence, c.name)) continue;
      const { command, cwd } = evidence;
      if (!showsExactly(command) || !showsExactly(cwd)) continue;
      // NOTE: the same text run in another directory is another command, so both parts are the identity.
      const identity = JSON.stringify([cwd, command]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      rows.push({ check: c.name, cwd, command, count: countOf(c) });
    }
  }
  if (rows.length === 0) return null;
  return { rows: rows.slice(0, MAX_ROWS), notPassed };
}

function render(a: Analysis, runId: string, ja: boolean): string {
  const head = ja
    ? ['検査', '実行場所', 'コマンド', '結果', 'runId']
    : ['Check', 'Dir', 'Command', 'Result', 'runId'];
  const lines = [
    ja ? '## 自己検証が実行して通ったコマンド' : '## Commands the self-verification ran and passed',
    '',
    `| ${head.join(' | ')} |`,
    '| --- | --- | --- | --- | --- |',
    ...a.rows.map(
      (r) => `| ${r.check} | \`${r.cwd}\` | \`${r.command}\` | ${r.count} | ${runId} |`,
    ),
    '',
    ja
      ? `表のコマンドは、同じコードに対してサーバー側で実行済みで、同じコマンドなら結果も同じです。表のコマンドは走らせ直さず、verify.md では runId \`${runId}\` を引用して根拠にしてください。表に無いコマンドは、検証役が自分で走らせる。`
      : `The commands in the table were already run server-side on this exact code, and the same command gives the same result. Do not re-run the commands in the table; cite runId \`${runId}\` in verify.md as the evidence. A command not in the table: you run it yourself.`,
  ];
  if (a.notPassed.length > 0) {
    const names = a.notPassed.join(', ');
    lines.push(
      ja
        ? `次の検査は通ったと確認できていません（${names}）。必要なら検証役が自分で走らせて確かめてください。`
        : `These checks are not confirmed as passed (${names}). Run them yourself if you need to check.`,
    );
  }
  return lines.join('\n');
}

/**
 * Build the reuse section from a job record. Pure.
 *
 * @param job - Record of the self-verification job / 自己検証ジョブの記録
 * @param language - Output language / 出力言語
 * @returns Markdown section, or '' when nothing may be handed over / セクション（渡せなければ空）
 */
export function buildReuseSection(job: ReuseJob, language: 'ja' | 'en'): string {
  const analysis = analyze(job);
  return analysis ? render(analysis, job.runId, language === 'ja') : '';
}

/**
 * The reuse section for the job that measured the worktree. Never throws: the
 * verifier context must still be built when the record or fingerprint cannot be read.
 *
 * @param taskId - Task of the job / タスクID
 * @param runId - Job that measured the worktree / 測定したジョブ
 * @param language - Output language / 出力言語
 * @param worktreePath - Worktree whose current code is compared with the job's / 現在のコードを照合する作業ツリー
 * @returns Markdown section, or '' / セクション（無ければ空）
 */
export async function jobReuseTableSection(
  taskId: number,
  runId: string,
  language: 'ja' | 'en',
  worktreePath: string,
): Promise<string> {
  try {
    // NOTE: dynamic, like the claim template section, so a partial store mock fails here, not at load.
    const { getJobByRunId } = await import('./verification-job-store');
    const job = await getJobByRunId(taskId, runId);
    if (!job) return '';
    // NOTE: same expression as the job's own keyAfter, computed last so no await sits between it and the render.
    const { buildCacheInputs, computeVerificationCacheKey } =
      await import('./verification-job-runner');
    const currentFingerprint = await computeVerificationCacheKey(
      await buildCacheInputs(taskId, worktreePath),
    );
    return buildReuseSection({ ...(job as ReuseJob), currentFingerprint }, language);
  } catch {
    return '';
  }
}
