/**
 * light-seat-run
 *
 * Chooses which jury decides a review of a diff that machine checks can settle:
 * the current seats (heavy), the current seats with the light ones asked in the
 * background (shadow / sampled), or the light seats (light). Not responsible
 * for asking a seat (two-seat-jury-run.ts passes that in) or for the criteria
 * (light-seat-ledger.ts).
 */
import { createLogger } from '../../../../config/logger';
import { bothReviewerSeatsAnswered } from '../../../workflow/verifier-tier-relief/relief-conditions';
import type { JurySeating } from '../jury-seats';
import type { TwoSeatRun } from '../two-seat-jury-run';
import {
  isSampledReview,
  loadLightSeatLedger,
  recordLightSaved,
  recordLightShadow,
} from './light-seat-ledger';
import { classifyReviewDiff, type ReviewDiffFile } from './review-diff-kind';

const log = createLogger('verification:light-seat');

/** The reviewed diff, as the route choice needs it. */
export interface LightSeatDiff {
  files: readonly ReviewDiffFile[];
  diffFingerprint: string | null;
}

export interface LightSeatPolicyArgs {
  taskId: number;
  diff: LightSeatDiff;
  heavy: JurySeating;
  assignLight: () => JurySeating;
  ask: (seating: JurySeating) => Promise<TwoSeatRun>;
  /** Called only for the seating whose verdict is used. */
  recordShortfalls: (seating: JurySeating) => void;
}

const pending = new Set<Promise<void>>();

/** Wait for the background shadow runs started so far. */
export async function flushLightShadows(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}

const premiumReviewers = (seating: JurySeating): number =>
  seating.plan.seats.filter((s) => s.role === 'reviewer' && s.entry.tier === 'premium').length;

const reviewerModels = (seating: JurySeating): string[] => seating.reviewers.map((s) => s.model);

function withPolicy(run: TwoSeatRun, seatPolicy: 'shadow' | 'sampled' | 'light'): TwoSeatRun {
  return { ...run, seating: { ...run.seating, seatPolicy } };
}

/** Spend of a light run whose verdict is not the review's own cost record. */
async function recordUnusedCost(taskId: number, run: TwoSeatRun): Promise<void> {
  const { recordReviewCost } = await import('../review-cost-record');
  await recordReviewCost({ taskId, jurors: run.result.jurors ?? [], verdict: run.result.verdict });
}

/**
 * Run the review on the jury its diff and the shadow record allow.
 *
 * Anything that is not clearly eligible — code or protected files, an operator
 * override, a light seat that cannot be filled, no premium call to save — runs
 * the current seats alone, with no record.
 *
 * @param args - Task, diff, both seatings and the asker / タスク・差分・席・問い合わせ関数
 * @returns The run whose verdict counts / 採用する実行結果
 */
export async function runWithLightSeatPolicy(args: LightSeatPolicyArgs): Promise<TwoSeatRun> {
  const { taskId, diff, heavy, ask } = args;
  const runHeavy = () => {
    args.recordShortfalls(heavy);
    return ask(heavy);
  };
  const { machineSufficient, kinds } = classifyReviewDiff(diff.files);
  if (!machineSufficient || process.env.RAPITAS_JURY_MODELS?.trim()) return runHeavy();
  const light = args.assignLight();
  const savedCalls = premiumReviewers(heavy) - premiumReviewers(light);
  // Without a premium call to save, a shadow run would only add cost.
  if (light.reviewers.some((s) => s.unmet) || savedCalls <= 0) return runHeavy();

  const seatKey = light.reviewers.map((s) => s.label).join('+');
  const fp = diff.diffFingerprint;
  const summary = fp
    ? await loadLightSeatLedger(seatKey).catch((err) => {
        log.warn({ err, taskId }, '[light-seat] ledger unreadable — current seats decide');
        return null;
      })
    : null;
  const sampled = !!summary?.satisfied && !!fp && isSampledReview(taskId, fp);

  if (summary?.satisfied && !sampled) {
    const run = await ask(light);
    const { verdict, seats } = run.result;
    if ((verdict === 'pass' || verdict === 'fail') && bothReviewerSeatsAnswered(seats)) {
      args.recordShortfalls(light);
      await recordLightSaved({
        taskId,
        savedCalls,
        diffFingerprint: fp,
        seatKey,
        replacedModels: reviewerModels(heavy),
        lightModels: reviewerModels(light),
        kinds,
        summary,
      });
      return withPolicy(run, 'light');
    }
    // A light jury that did not fully answer decides nothing.
    await recordUnusedCost(taskId, run);
    return runHeavy();
  }

  const heavyRun = await runHeavy();
  const reviewedAt = new Date().toISOString();
  // In the background: the shadow must neither lengthen the verify save nor be
  // able to fail the review.
  const job: Promise<void> = (async () => {
    const run = await ask(light);
    await recordUnusedCost(taskId, run);
    await recordLightShadow({
      taskId,
      diffFingerprint: fp,
      seatKey,
      reviewedAt,
      heavyVerdict: heavyRun.result.verdict,
      lightVerdict: bothReviewerSeatsAnswered(run.result.seats) ? run.result.verdict : 'unknown',
      kinds,
      sampled,
    });
  })()
    .catch((err) => log.warn({ err, taskId }, '[light-seat] shadow run failed'))
    .finally(() => pending.delete(job));
  pending.add(job);
  return withPolicy(heavyRun, sampled ? 'sampled' : 'shadow');
}
