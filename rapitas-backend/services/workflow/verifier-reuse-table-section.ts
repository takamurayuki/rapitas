/**
 * verifier-reuse-table-section
 *
 * Renders the part of the verifier's first instruction that hands over the checks
 * the server-side self-verification already passed (name, count, runId) and tells
 * the verifier to cite that runId instead of running the same command again.
 * Not responsible for running the job, nor for the pass/fail criteria of the gate.
 */
import type { VerificationCheck } from '../agents/verification/verification-check-types';

/** The slice of a verification job record this section reads. / このセクションが読むジョブ記録 */
export interface ReuseJob {
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  unverifiable?: boolean;
  checks?: VerificationCheck[];
}

/** Checks that never decide the verdict, so they are never shown as "passed". */
const NON_DECIDING = new Set<string>(['scope', 'acceptance']);

/** Words in an acceptance criterion that name a self-verification check. */
const NAMING_PATTERNS: ReadonlyArray<{ check: string; pattern: RegExp }> = [
  { check: 'lint', pattern: /eslint|\blint\b/ },
  { check: 'typecheck', pattern: /\btsc\b|typecheck|型検査|型チェック/ },
  { check: 'format', pattern: /prettier/ },
  { check: 'test', pattern: /bun test|vitest|\bjest\b|\.test\./ },
];

/** Commands a criterion may name that self-verification has no check for. */
const COMMAND_SPAN =
  /`((?:bunx?|npm|pnpm|yarn|npx|node|cargo|pytest|python3?|go|make|playwright)\s[^`]*)`/gi;

interface Analysis {
  passed: Array<{ name: string; count: string; named: boolean }>;
  notPassed: string[];
  extraCommands: string[];
}

function normalize(text: string): string {
  // NFKC folds full-width letters, so "ＥＳＬｉｎｔ" still names eslint.
  return text.normalize('NFKC').toLowerCase();
}

function namedChecks(criteria: readonly string[]): Set<string> {
  const text = normalize(criteria.join('\n'));
  return new Set(NAMING_PATTERNS.filter((n) => n.pattern.test(text)).map((n) => n.check));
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

function extraCommandsOf(criteria: readonly string[]): string[] {
  const found: string[] = [];
  for (const m of criteria.join('\n').matchAll(COMMAND_SPAN)) {
    const command = (m[1] ?? '').trim();
    const text = normalize(command);
    if (NAMING_PATTERNS.some((n) => n.pattern.test(text))) continue;
    if (!found.includes(command)) found.push(command);
  }
  return found;
}

/** One language-independent judgement: both languages render the same analysis. */
function analyze(job: ReuseJob, criteria: readonly string[]): Analysis | null {
  if (job.status !== 'completed' || job.unverifiable === true) return null;
  const checks = (job.checks ?? []).filter((c) => !NON_DECIDING.has(c.name));
  const named = namedChecks(criteria);
  const notPassed = [
    ...new Set(checks.filter((c) => c.ran && !c.advisory && !isCleanPass(c)).map((c) => c.name)),
  ];
  // NOTE: a name with any non-clean row is never "passed", and each name appears once.
  const seen = new Set<string>();
  const passed = checks
    .filter((c) => isCleanPass(c) && !notPassed.includes(c.name))
    .filter((c) => !seen.has(c.name) && seen.add(c.name))
    .map((c) => ({ name: c.name as string, count: countOf(c), named: named.has(c.name) }));
  if (passed.length === 0) return null;
  return { passed, notPassed, extraCommands: extraCommandsOf(criteria) };
}

function render(a: Analysis, runId: string, ja: boolean): string {
  const noteNamed = ja
    ? '完了条件が名指ししているため、検証役が自分で走らせる'
    : 'named by the acceptance criteria: you run it yourself';
  const head = ja ? ['検査', '結果', 'runId', '注記'] : ['Check', 'Result', 'runId', 'Note'];
  const lines = [
    ja ? '## 自己検証で通った検査' : '## Checks the self-verification passed',
    '',
    `| ${head.join(' | ')} |`,
    '| --- | --- | --- | --- |',
    ...a.passed.map((p) => `| ${p.name} | ${p.count} | ${runId} | ${p.named ? noteNamed : ''} |`),
    '',
  ];
  if (a.passed.some((p) => !p.named)) {
    lines.push(
      ja
        ? `表の検査は、同じコードに対してサーバー側で実行済みです。注記の無い行は同じコマンドを走らせ直さず、verify.md では runId \`${runId}\` を引用して根拠にしてください。`
        : `The checks in the table were already run server-side on this exact code. For rows without a note, do not re-run the same command; cite runId \`${runId}\` in verify.md as the evidence.`,
    );
  }
  if (a.notPassed.length > 0) {
    const names = a.notPassed.join(', ');
    lines.push(
      ja
        ? `次の検査は通ったと確認できていません（${names}）。必要なら検証役が自分で走らせて確かめてください。`
        : `These checks are not confirmed as passed (${names}). Run them yourself if you need to check.`,
    );
  }
  for (const command of a.extraCommands) {
    lines.push(
      ja
        ? `完了条件が名指しする \`${command}\` は自己検証に無い検査なので、検証役が走らせる。`
        : `The acceptance criteria name \`${command}\`, which self-verification has no check for: you run it.`,
    );
  }
  return lines.join('\n');
}

/**
 * Build the reuse section from a job record. Pure.
 *
 * @param job - Record of the self-verification job / 自己検証ジョブの記録
 * @param criteria - Acceptance criteria text / 完了条件の文
 * @param language - Output language / 出力言語
 * @returns Markdown section, or '' when nothing may be handed over / セクション（渡せなければ空）
 */
export function buildReuseSection(
  job: ReuseJob,
  criteria: readonly string[],
  language: 'ja' | 'en',
): string {
  const analysis = analyze(job, criteria);
  return analysis ? render(analysis, job.runId, language === 'ja') : '';
}

/**
 * The reuse section for the job that measured the worktree. Never throws: the
 * verifier context must still be built when the record cannot be read.
 *
 * @param taskId - Task of the job / タスクID
 * @param runId - Job that measured the worktree / 測定したジョブ
 * @param criteria - Acceptance criteria text / 完了条件の文
 * @param language - Output language / 出力言語
 * @returns Markdown section, or '' / セクション（無ければ空）
 */
export async function jobReuseTableSection(
  taskId: number,
  runId: string,
  criteria: readonly string[],
  language: 'ja' | 'en',
): Promise<string> {
  try {
    // NOTE: dynamic, like the claim template section, so a partial store mock fails here, not at load.
    const { getJobByRunId } = await import('./verification-job-store');
    const job = await getJobByRunId(taskId, runId);
    return job ? buildReuseSection(job as ReuseJob, criteria, language) : '';
  } catch {
    return '';
  }
}
