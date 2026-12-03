/**
 * zero-diff-pr-completion
 *
 * Decides whether a conflict-resolution task with an empty worktree diff has
 * had its goal reached on ANOTHER pull request (the one it was filed to
 * un-conflict), and waives the `tests-not-run` claim rejection only then.
 * Not responsible for recording evidence or completing (zero-diff-pr-settle.ts).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { ValidationResult } from './phase-output-validator';
import { checkVerifyClaim, parseVerifyClaim, type MeasuredVerification } from './verify-claim';

const execFileAsync = promisify(execFile);
const log = createLogger('workflow:zero-diff-pr-completion');
/** GitHub answers UNKNOWN while it recomputes mergeability; poll briefly. */
const UNKNOWN_RETRIES = 3;
const UNKNOWN_RETRY_MS = 5_000;
/** Title of the system-filed resolver (conflict-task.ts). */
const SYSTEM_CONFLICT_TITLE = /^PR #\d+ の競合を解消/;

/** `gh pr view` fields read for the verdict. / 判定に読む PR の情報 */
export interface TargetPr {
  number: number;
  state: string;
  mergedAt: string | null;
  mergeable: string | null;
  mergeStateStatus: string | null;
  headRefOid: string | null;
}

/** What was confirmed, kept as the completion's evidence. / 完了の根拠 */
export interface ZeroDiffEvidence {
  prNumber: number;
  repository: string;
  state: string;
  mergeable: string | null;
  mergeStateStatus: string | null;
  headSha: string | null;
  mergedAt: string | null;
  checkedAt: string;
}

/** `system`: filed by the conflict watcher; `manual`: filed by a person. / 起票の形 */
export type ConflictTaskForm = 'system' | 'manual';

export type ZeroDiffVerdict =
  | { kind: 'not_applicable' }
  | {
      kind: 'unconfirmed';
      form: ConflictTaskForm;
      prNumber: number;
      reason: string;
      /** True only when GitHub reports the target PR as conflicting. */
      dirty: boolean;
    }
  | { kind: 'confirmed'; form: ConflictTaskForm; evidence: ZeroDiffEvidence };

/** Injectable reads, so tests never call git or GitHub. / テスト用の差し替え */
export interface ZeroDiffDeps {
  pathExists: (path: string) => boolean;
  resolveBaseBranch: (taskId: number) => Promise<string | null>;
  /** Number of changed files; throws when the diff cannot be read. */
  countDiff: (worktree: string, baseBranch: string | null) => Promise<number>;
  resolveIntegrationId: (
    repositoryUrl: string | null,
    workingDirectory: string | null,
  ) => Promise<number | null>;
  readPr: (repository: string, prNumber: number) => Promise<TargetPr>;
  sleep: (ms: number) => Promise<void>;
}

// NOTE: git / task-resolver / pr-link are imported lazily: their static graph
// reaches modules the completion-path tests mock only partially.
const defaultDeps: ZeroDiffDeps = {
  pathExists: existsSync,
  resolveBaseBranch: async (taskId) =>
    (await import('../task/task-resolver')).resolvePreferredBaseBranch(taskId),
  countDiff: async (worktree, baseBranch) => {
    const { getDiff } = await import('../agents/orchestrator/git-operations/core/diff-structured');
    return (await getDiff(worktree, undefined, baseBranch, { strict: true })).length;
  },
  resolveIntegrationId: async (repositoryUrl, workingDirectory) =>
    (await import('../github/pr-link')).resolveIntegrationId(
      prisma,
      repositoryUrl,
      workingDirectory,
    ),
  readPr: async (repository, prNumber) => {
    const gh = process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh';
    // `--repo` so a same-numbered PR of another repository is never read.
    const args = ['pr', 'view', String(prNumber), '--repo', repository, '--json', PR_FIELDS];
    const { stdout } = await execFileAsync(gh, args, { encoding: 'utf8', timeout: 60_000 });
    return JSON.parse(stdout) as TargetPr;
  },
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

const PR_FIELDS = 'number,state,mergedAt,mergeable,mergeStateStatus,headRefOid';
const RESOLVES = String.raw`(?!\d)\s*(?:「[^」]*」)?\s*の(?:マージ)?競合を(?:解消|解決|解く|解い)`;
const SENTENCE_END = /[。．！？!?\n]/;
/** Only a bare statement, a list marker or a goal label may precede it (「- 目的:」「1.」). */
const LEAD_IN = /^\s*(?:[-*・]|\d+[.)．])?\s*(?:(?:目的|ゴール|やること|依頼|内容)\s*[:：]\s*)?$/;
/** Anywhere in the text: rules it out, assigns it elsewhere or cites an example. */
const EXCLUSION =
  /対象外|範囲外|スコープ外|以外|除|不要|しない|行わない|[別他]の?タスク|例[:：え]|例として|の例/;
/** Present/imperative endings only: a past tense (した/た) records work already done. */
const AFFIRMATIVE_TAIL = /^(?:する|します|して|て)?(?:ください|下さい)?\s*$/;

/**
 * Whether title or description says the task resolves THIS PR's conflict.
 * NOTE: Allowlisted lead-in and ending; any exclusion cue in the text vetoes it.
 */
function namesConflictOf(text: string | null | undefined, prNumber: number): boolean {
  const source = text ?? '';
  if (EXCLUSION.test(source)) return false;
  for (const m of source.matchAll(new RegExp(String.raw`PR\s*#${prNumber}` + RESOLVES, 'g'))) {
    const at = m.index ?? 0;
    const head = source.slice(0, at).split(SENTENCE_END).pop() ?? '';
    const tail = source.slice(at + m[0].length).split(SENTENCE_END)[0] ?? '';
    if (LEAD_IN.test(head) && AFFIRMATIVE_TAIL.test(tail)) return true;
  }
  return false;
}

/**
 * Classify a task's empty-diff completion against its target PR.
 *
 * @param taskId - Task being verified / 対象タスクID
 * @param overrides - Injected reads (tests) / 読み取りの差し替え
 * @returns not_applicable (ordinary path), unconfirmed (must not complete) or confirmed / 判定
 * @throws When the task row cannot be read / タスクを読めない場合
 */
export async function classifyZeroDiffTarget(
  taskId: number,
  overrides: Partial<ZeroDiffDeps> = {},
): Promise<ZeroDiffVerdict> {
  const deps = { ...defaultDeps, ...overrides };
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      description: true,
      githubPrId: true,
      theme: { select: { repositoryUrl: true, workingDirectory: true } },
    },
  });
  const prNumber = task?.githubPrId;
  if (!task || prNumber == null) return { kind: 'not_applicable' };
  if (!namesConflictOf(task.title, prNumber) && !namesConflictOf(task.description, prNumber)) {
    return { kind: 'not_applicable' };
  }
  const form: ConflictTaskForm = SYSTEM_CONFLICT_TITLE.test(task.title ?? '') ? 'system' : 'manual';
  const unconfirmed = (reason: string, dirty = false): ZeroDiffVerdict => ({
    kind: 'unconfirmed',
    form,
    prNumber,
    reason,
    dirty,
  });

  try {
    const session = await prisma.agentSession.findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    });
    const worktree = session?.worktreePath;
    if (!worktree || !deps.pathExists(worktree)) {
      // A system resolver keeps its existing completion path without a worktree.
      return form === 'system' ? { kind: 'not_applicable' } : unconfirmed('no_worktree');
    }
    let changed: number;
    try {
      changed = await deps.countDiff(worktree, await deps.resolveBaseBranch(taskId));
    } catch (err) {
      log.warn({ err, taskId }, '[zero-diff] diff unavailable');
      return unconfirmed('diff_unavailable');
    }
    if (changed > 0) return { kind: 'not_applicable' };

    const integrationId = await deps.resolveIntegrationId(
      task.theme?.repositoryUrl ?? null,
      task.theme?.workingDirectory ?? null,
    );
    if (integrationId == null) return unconfirmed('repository_unresolved');
    const [integration, row] = await Promise.all([
      prisma.gitHubIntegration.findUnique({
        where: { id: integrationId },
        select: { ownerName: true, repositoryName: true },
      }),
      prisma.gitHubPullRequest.findFirst({
        where: { integrationId, prNumber },
        select: { linkedTaskId: true },
      }),
    ]);
    if (!integration) return unconfirmed('repository_unresolved');
    if (!row) return unconfirmed('pr_not_on_record');
    // The task's own deliverable PR is not a PR it was filed to un-conflict.
    if (row.linkedTaskId === taskId) return unconfirmed('pr_is_own_deliverable');

    const repository = `${integration.ownerName}/${integration.repositoryName}`;
    let pr = await deps.readPr(repository, prNumber);
    for (let attempt = 0; attempt < UNKNOWN_RETRIES && isUndecided(pr); attempt++) {
      await deps.sleep(UNKNOWN_RETRY_MS);
      pr = await deps.readPr(repository, prNumber);
    }
    if (pr.number !== prNumber) return unconfirmed('pr_number_mismatch');
    const refusal = refusalOf(pr);
    if (refusal) return unconfirmed(refusal.reason, refusal.dirty);
    return {
      kind: 'confirmed',
      form,
      evidence: {
        prNumber,
        repository,
        state: pr.state,
        mergeable: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus,
        headSha: pr.headRefOid,
        mergedAt: pr.mergedAt,
        checkedAt: new Date().toISOString(),
      },
    };
  } catch (err) {
    log.warn({ err, taskId, prNumber }, '[zero-diff] target PR could not be confirmed');
    return unconfirmed('lookup_failed');
  }
}

function isUndecided(pr: TargetPr): boolean {
  return pr.state === 'OPEN' && (pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN');
}

/** Why the PR does not prove the conflict is gone, or null when it does. */
function refusalOf(pr: TargetPr): { reason: string; dirty: boolean } | null {
  if (pr.state === 'MERGED') {
    return pr.mergedAt && !Number.isNaN(Date.parse(pr.mergedAt))
      ? null
      : { reason: 'merged_without_timestamp', dirty: false };
  }
  if (pr.state !== 'OPEN') return { reason: 'pr_closed', dirty: false };
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    return { reason: 'pr_conflicting', dirty: true };
  }
  // BLOCKED / UNSTABLE only mean CI or review is pending: not a conflict.
  if (pr.mergeable !== 'MERGEABLE' || !pr.mergeStateStatus || pr.mergeStateStatus === 'UNKNOWN') {
    return { reason: 'pr_mergeability_unknown', dirty: false };
  }
  return null;
}

const CLAIM_BLOCK = /^```json:verify-claim[ \t]*\r?\n[\s\S]*?^```[ \t]*\r?$/gm;

/**
 * Waive the `tests-not-run` rejection for a confirmed zero-diff conflict task.
 * Every other rejection stays, and the prose is still judged without the claim.
 *
 * @param p.taskId - Task / タスクID
 * @param p.content - verify.md body / verify.md 本文
 * @param p.planContent - plan.md body / plan.md 本文
 * @param p.measured - Job the claim cites / 主張が引く実測
 * @param p.result - Validator result to possibly replace / 元の判定
 * @param overrides - Injected reads (tests) / 読み取りの差し替え
 * @returns The original result unless every waiver condition holds / 判定
 */
export async function applyZeroDiffClaimExemption(
  p: {
    taskId: number;
    content: string;
    planContent?: string;
    measured: MeasuredVerification | undefined;
    result: ValidationResult;
  },
  overrides: Partial<ZeroDiffDeps> = {},
): Promise<ValidationResult> {
  const { result, content, measured } = p;
  if (result.ok) return result;
  const verdict = checkVerifyClaim(content, measured);
  if (verdict.kind !== 'rejected' || verdict.code !== 'tests-not-run') return result;
  const parsed = parseVerifyClaim(content);
  if (parsed.kind !== 'ok') return result;
  const { overall, tests } = parsed.claim;
  if (overall !== 'success' || tests.ran || tests.failed !== 0) return result;
  if (tests.passed !== null && tests.passed !== 0) return result;
  // A run that only lost its pass count is not "no tests to run".
  if (measured?.job?.checks?.find((c) => c.name === 'test')?.ran === true) return result;
  try {
    const target = await classifyZeroDiffTarget(p.taskId, overrides);
    if (target.kind !== 'confirmed') return result;
    const { validateVerify } = await import('./phase-output-validator');
    return validateVerify(content.replace(CLAIM_BLOCK, ''), p.planContent, measured);
  } catch (err) {
    log.warn({ err, taskId: p.taskId }, '[zero-diff] exemption check failed; rejection stands');
    return result;
  }
}
