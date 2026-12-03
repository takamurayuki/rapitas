/**
 * github-outage/verify-hold
 *
 * The verifier side of the outage gate (task 1731, operator decision d1=B): the instruction that
 * tells the verifier not to fail a task on CI during an outage, and the hold that keeps a
 * CI-based rejection from bouncing a PR task whose own self-verify passed on the PR head. Such a
 * task is parked in the ordinary CI-wait shape instead, so its slot is released and the watcher
 * re-checks CI after recovery. A failure that reproduces locally still bounces as before.
 * Not responsible for detecting the outage (gate.ts) or for the bounce itself (verify-self-repair).
 */
import { existsSync } from 'node:fs';
import { createLogger } from '../../../config/logger';
import { outageDeps } from './gate';
import { getOutageState, isGithubOutageHoldActive, isRepoSuspected } from './state';

const log = createLogger('workflow:github-outage-verify-hold');

/** Recorded as the hold transition's `source`; the metadata carries `waitReason`. */
export const OUTAGE_VERIFY_HOLD_SOURCE = 'github_outage_verify_hold';
export const OUTAGE_WAIT_REASON = 'github_outage';

/** The self-verify run that last passed for a task, and the commit it ran on. */
export interface PassingRun {
  runId: string;
  revision: string | null;
}

let passingOverride: ((taskId: number) => Promise<PassingRun | null>) | null = null;

/**
 * Test-only: replace the passing self-verify lookup. null restores the real one.
 *
 * @param fn - Fake lookup / 偽の照会
 */
export function _setPassingRunLookupForTests(fn: typeof passingOverride): void {
  passingOverride = fn;
}

async function findPassing(taskId: number): Promise<PassingRun | null> {
  if (passingOverride) return passingOverride(taskId);
  const { findPassingJob } = await import('../self-verify-miss');
  return findPassingJob(taskId);
}

const jst = (ms: number): string =>
  new Date(ms + 9 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');

/**
 * The verifier instruction for an ongoing outage, placed LAST so no earlier CI instruction
 * (e.g. "a failed CI is a real failure") overrides it. Empty when there is no episode.
 *
 * @param language - Prompt language / 指示文の言語
 * @returns The section, prefixed with a blank line, or '' / 指示の節（無ければ空）
 */
export function buildOutageVerifierNotice(language: 'ja' | 'en'): string {
  const ep = getOutageState().episode;
  if (!ep) return '';
  const reasons = ep.reasons.join(' / ') || '-';
  if (language === 'en') {
    return [
      '',
      '## Judging during a GitHub outage (this section overrides every earlier CI instruction)',
      `GitHub is ${ep.kind === 'outage' ? 'in an outage' : 'suspected of an outage'} since ${jst(ep.startedAt)} JST (${reasons}).`,
      '- Do NOT count a CI failure, a CI that has not run, a queued run or a cancelled run as a reason for failure: it is most likely caused by the outage and is no evidence of a defect.',
      '- Judge pass/fail by the measured results of the self-verify API (run-verification).',
      '- Write the CI item in verify.md as "held for the GitHub outage" — neither passed nor failed.',
      '- A failure that reproduces locally (self-verify, tests, lint, type check) is still a failure.',
      'CI is re-run automatically after recovery, and the PR merges only after the required checks pass.',
    ].join('\n');
  }
  return [
    '',
    '## GitHub の障害中の判定（この節は CI に関する前の指示より優先）',
    `GitHub は今、${ep.kind === 'outage' ? '障害中' : '障害の疑いがある状態'}です（${jst(ep.startedAt)} から。理由: ${reasons}）。`,
    '- CI の失敗・未実行・順番待ち・取り消しを、失敗の理由にしないでください。障害が原因の可能性が高く、実装の欠陥の証拠になりません。',
    '- 合否は自己検証 API（run-verification）の実測で判定してください。',
    '- verify.md の CI の項目は「障害のため保留」と書いてください。成功とも失敗とも書きません。',
    '- ローカルで再現する失敗（自己検証・テスト・lint・型検査の失敗）は、今までどおり失敗として扱ってください。',
    'CI は復旧後に自動で実行し直し、必須の検査が通ってからマージします。',
  ].join('\n');
}

/** Inputs of one verify-repair attempt, as attemptVerifyRepair received them. */
export interface OutageHoldInput {
  taskId: number;
  currentStatus: string | null;
  reason: string;
  grounds?: { missGate?: 'none' };
}

/**
 * Park the task for its required merge instead of bouncing it, when ALL hold: an outage applies to
 * the task, it is not a pre-publication or conflict rejection, the task has a PR, and the task's
 * latest self-verify passed on exactly the PR's current head. Never throws.
 *
 * @param p - The repair attempt / 差し戻しの入力
 * @returns True when the task was parked (caller must neither bounce nor block) / 保留したら true
 */
export async function holdVerifyRepairForOutage(p: OutageHoldInput): Promise<boolean> {
  try {
    const s = getOutageState();
    if (!s.episode && !s.waiting[String(p.taskId)]) return false;
    // verify_done is the pre-publication gate; missGate 'none' is a merge conflict — both local.
    if (!p.currentStatus || p.currentStatus === 'verify_done' || p.currentStatus === 'completed') {
      return false;
    }
    if (p.grounds?.missGate === 'none') return false;
    const { prisma } = await import('../../../config/database');
    const task = await prisma.task.findUnique({
      where: { id: p.taskId },
      select: {
        githubPrId: true,
        workingDirectory: true,
        theme: { select: { workingDirectory: true } },
      },
    });
    if (task?.githubPrId == null) return false;
    const cwd = [task.workingDirectory, task.theme?.workingDirectory, process.cwd()].find(
      (d): d is string => !!d && existsSync(d),
    );
    if (!cwd) return false;
    const head = await outageDeps().readPrHead(cwd, task.githubPrId);
    if (!head) return false; // cannot tell what CI would test: bounce as before
    if (!isGithubOutageHoldActive(p.taskId) && !isRepoSuspected(head.repo)) return false;
    const passing = await findPassing(p.taskId);
    // Pushed-but-different code (or unpushed edits) must not ride the CI wait into a merge.
    if (!passing || passing.revision !== head.sha) return false;
    const { holdForRequiredMerge } = await import('../required-merge-hold');
    const held = await holdForRequiredMerge({
      taskId: p.taskId,
      fromStatus: p.currentStatus,
      source: OUTAGE_VERIFY_HOLD_SOURCE,
      metadata: {
        waitReason: OUTAGE_WAIT_REASON,
        episodeId: getOutageState().episode?.id ?? null,
        runId: passing.runId,
        headSha: head.sha,
        reason: p.reason.slice(0, 500),
      },
      requireNotExcluded: true,
    });
    if (held) {
      log.info({ taskId: p.taskId }, '[github-outage] CI-based rejection held for the outage');
    }
    return held;
  } catch (err) {
    log.warn({ err, taskId: p.taskId }, '[github-outage] Verify hold failed — bouncing as before');
    return false;
  }
}
