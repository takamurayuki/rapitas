/**
 * ci-repair-round / judge-section
 *
 * Decides which head SHA the verifier may judge CI on during a CI-repair
 * round, and renders that as a prompt section. Not responsible for publishing
 * the fix (ci-repair-publish.ts) or for the rest of the verifier context.
 */
import { readCiRepairRound, type CiRepairRoundRecord } from './round-state';
import {
  readLiveGitState,
  resolvePublishTarget,
  type GitRunner,
  type LiveGitState,
} from './publish-target';

/** The SHA the verifier may judge CI on, and why. */
export interface CiJudgeTarget {
  /**
   * `pushed`: the fix is on the PR head. `no_diff`: nothing changed, the failed
   * head is current. `blocked`: publication failed. `unverified`: no record
   * and git cannot prove the head is published. `none`: not a CI-repair round.
   */
  kind: 'pushed' | 'no_diff' | 'blocked' | 'unverified' | 'none';
  sha: string | null;
}

/**
 * Pick the judge target from the round record (and, when the record is
 * missing, from live git state). Pure — plan §公開処理の結果と、検証担当が判定する SHA の規則.
 *
 * @param round - Durable round record / CI 修正の回の記録
 * @param live - Live git state, used only when no publication record exists / 記録がない場合の git の実測
 * @returns The target / 判定対象
 */
export function selectCiJudgeTarget(
  round: CiRepairRoundRecord,
  live?: LiveGitState,
): CiJudgeTarget {
  if (!round.inRound) return { kind: 'none', sha: null };
  const pub = round.publish;
  if (pub?.cause === 'ci_repair_fix_pushed' && pub.pushedSha) {
    return { kind: 'pushed', sha: pub.pushedSha };
  }
  if (pub?.cause === 'ci_repair_no_diff' && round.failedHeadSha) {
    return { kind: 'no_diff', sha: round.failedHeadSha };
  }
  if (pub?.cause === 'ci_repair_publish_failed') return { kind: 'blocked', sha: null };
  // No usable record (older process, or a restart between push and record):
  // trust only a head that git shows is both committed and on the remote.
  if (!live || live.dirtyCount !== 0 || !live.localHead || live.localHead !== live.remoteHead) {
    return { kind: 'unverified', sha: null };
  }
  if (round.failedHeadSha && live.localHead === round.failedHeadSha) {
    return { kind: 'no_diff', sha: round.failedHeadSha };
  }
  return { kind: 'pushed', sha: live.localHead };
}

/** Task 1729: a red non-required check has nothing for the repair round to fix. */
const REQUIRED_CHECKS_RULE =
  "Judge CI with required checks only: the `required` and `conditional` entries of the target repository's .github/quality-gates.json (if it cannot be read, treat every check as required). Record a failing non-required check that does not correspond to an acceptance criterion as a concern; it makes neither the verdict nor `overall` a failure. A failure corresponding to an acceptance criterion must fail both the verdict and `overall`, even for a non-required check; this rule takes precedence over that exemption.";

/**
 * Render the verifier prompt section for the target ('' outside a round).
 *
 * @param target - Result of selectCiJudgeTarget / 判定対象
 * @param failedHeadSha - SHA whose CI failed / CI が失敗した SHA
 * @returns Markdown section or '' / 節の文字列
 */
export function buildCiRepairJudgeSection(
  target: CiJudgeTarget,
  failedHeadSha: string | null,
): string {
  if (target.kind === 'none') return '';
  const failed = failedHeadSha ?? '(unknown)';
  const head = '## CI repair round: judge target';
  if (target.kind === 'pushed') {
    return `${head}
Judge CI only on: ${target.sha}
The implementer's fix was committed and pushed to the PR branch before this verification. If CI on ${target.sha} is pending, treat it as publication pending, not as a failure; decide the technical verdict from your own measured self-verification. The failure on ${failed} is historical evidence, not the current result — do not bounce because of it.
${REQUIRED_CHECKS_RULE}`;
  }
  if (target.kind === 'no_diff') {
    return `${head}
Judge CI only on: ${target.sha}
The implementer changed nothing, so ${target.sha} is still the PR head and its CI is the current result. Judge it as failing when a required check failed.
${REQUIRED_CHECKS_RULE}`;
  }
  return `${head}
Do not judge CI on any SHA in this round. ${
    target.kind === 'blocked'
      ? 'Publishing the fix failed and was recorded as ci_repair_publish_failed.'
      : 'There may be unpublished changes, or the PR head could not be confirmed.'
  } Decide the technical verdict from your own measured self-verification only, and record CI as publication pending. The failure on ${failed} is historical evidence, not the current result.`;
}

/**
 * Build the section for a task from its durable round record (and live git
 * when the record is missing). Returns '' outside a round or when unreadable.
 *
 * @param taskId - Task id / タスクID
 * @param git - git runner for the live fallback / git 実行関数
 * @returns Markdown section or '' / 節の文字列
 */
export async function loadCiRepairJudgeSection(taskId: number, git?: GitRunner): Promise<string> {
  const round = await readCiRepairRound(taskId);
  if (!round?.inRound) return '';
  let live: LiveGitState | undefined;
  if (!round.publish) {
    const target = await resolvePublishTarget(taskId);
    if (target) live = await readLiveGitState(target.cwd, target.branch, git);
  }
  return buildCiRepairJudgeSection(selectCiJudgeTarget(round, live), round.failedHeadSha);
}
