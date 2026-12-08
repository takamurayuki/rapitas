/**
 * candidate-shadow-run
 *
 * Asks candidate models the review the current seats just answered, in the
 * background, and records the comparison per reviewer role. The verdict of the
 * review is never touched. Not responsible for whether a candidate may run
 * (candidate-shadow-policy.ts) or for the criteria (candidate-shadow-ledger.ts).
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../../../../config/logger';
import { getAuxAiMode } from '../../../../utils/ai-client';
import type { JurorVerdict } from '../adversarial-diff-review-verdict';
import type { JurorSpec } from '../jury-panel';
import type { LightSeatDiff } from '../light-seat/light-seat-run';
import { classifyReviewDiff } from '../light-seat/review-diff-kind';
import type { TwoSeatRun } from '../two-seat-jury-run';
import { recordCandidateFailure } from './candidate-shadow-failure-record';
import { recordCandidateRow, reserveShadowRun } from './candidate-shadow-ledger';
import {
  isIndependentOfImplementers,
  isSafeToSend,
  isSampledForCandidates,
  loadImplementerVendors,
  readCandidateShadowConfig,
  resolveCandidate,
  type CandidateModel,
} from './candidate-shadow-policy';
import type { CandidateShadowConfig } from './candidate-shadow-types';

const log = createLogger('verification:candidate-shadow');

export interface CandidateShadowArgs {
  taskId: number;
  diff: LightSeatDiff;
  /** The text the current reviewers were sent. */
  prompt: string;
  /** The run whose verdict counts. */
  current: TwoSeatRun;
  /** Asks one candidate that same text, leaving shared juror state alone. */
  ask: (seat: JurorSpec) => Promise<JurorVerdict>;
}

/** What is compared of one seat's answer. */
interface SeatAnswer {
  role: string;
  verdict: JurorVerdict['verdict'];
  unknownReason?: string;
  hashes: Set<string>;
  uncriteria: number;
  durationMs: number | null;
  tokens: number | null;
}

const pending = new Set<Promise<void>>();

/** Wait for the candidate shadows started so far. */
export async function flushCandidateShadows(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}

function answerOf(role: string, juror: JurorVerdict): SeatAnswer {
  const findings = juror.findings ?? [];
  return {
    role,
    verdict: juror.verdict,
    unknownReason: juror.unknownReason,
    hashes: new Set(
      findings
        .filter((f) => f.criterion)
        .map((f) =>
          createHash('sha256').update(`${f.criterion}|${f.severity}`).digest('hex').slice(0, 12),
        ),
    ),
    uncriteria: findings.filter((f) => !f.criterion).length,
    durationMs: juror.usage?.durationMs ?? null,
    // 0 is how a call that reports no usage arrives (juror-call.ts).
    tokens: juror.usage?.tokensUsed || null,
  };
}

/** The reviewer seats the current verdict was composed from. */
function reviewerAnswers(run: TwoSeatRun): SeatAnswer[] {
  const jurors = (run.result.jurors ?? []) as Array<JurorVerdict & { seatId?: string }>;
  return jurors
    .filter((j) => j.seatId === 'reviewer-1' || j.seatId === 'reviewer-2')
    .map((j) => answerOf(j.seatId!, j));
}

async function shadowOne(
  key: string,
  candidate: CandidateModel,
  args: CandidateShadowArgs,
  current: SeatAnswer[],
  config: CandidateShadowConfig,
  reviewedAt: string,
): Promise<void> {
  const { taskId } = args;
  const diffFingerprint = args.diff.diffFingerprint!;
  const reservationId = await reserveShadowRun({
    cap: config.dailyCap,
    taskId,
    candidateKey: key,
    diffFingerprint,
  });
  if (!reservationId) return;
  for (const ours of current) {
    const theirs = answerOf(ours.role, await args.ask(candidate.spec));
    // A call that never answered (error, timeout) says nothing about the model.
    if (theirs.verdict === 'unknown' && theirs.unknownReason !== 'unparsable') {
      log.warn(
        { taskId, candidate: key, role: ours.role, failure: theirs.unknownReason },
        '[candidate-shadow] no comparison recorded',
      );
      // Antigravity only (task 1817): its checks refuse far more often than the
      // other routes fail, and an unrecorded refusal would look like "not run".
      if (candidate.spec.cliRoute === 'agy') {
        await recordCandidateFailure({
          kind: 'failure',
          taskId,
          role: ours.role,
          candidateKey: key,
          vendor: candidate.vendor,
          model: candidate.spec.model,
          reason: theirs.unknownReason === 'timeout' ? 'timeout' : 'error',
          diffFingerprint,
          reviewedAt,
          reservationId,
        });
      }
      continue;
    }
    const judged = ours.verdict !== 'unknown' && theirs.verdict !== 'unknown';
    await recordCandidateRow({
      taskId,
      role: ours.role,
      candidateKey: key,
      currentVerdict: ours.verdict,
      candidateVerdict: theirs.verdict,
      match: judged ? ours.verdict === theirs.verdict : null,
      candidateOnlyHashes: [...theirs.hashes].filter((h) => !ours.hashes.has(h)),
      currentOnlyHashes: [...ours.hashes].filter((h) => !theirs.hashes.has(h)),
      uncriteriaCount: { candidate: theirs.uncriteria, current: ours.uncriteria },
      currentDurationMs: ours.durationMs,
      candidateDurationMs: theirs.durationMs,
      currentTokens: ours.tokens,
      candidateTokens: theirs.tokens,
      diffFingerprint,
      reviewedAt,
      reservationId,
      vendor: candidate.vendor,
      model: candidate.spec.model,
    });
  }
}

const failureOf = (err: unknown) => (err instanceof Error ? err.name : typeof err);

async function shadowAll(
  args: CandidateShadowArgs,
  current: SeatAnswer[],
  config: CandidateShadowConfig,
  reviewedAt: string,
): Promise<void> {
  const { taskId, diff, prompt } = args;
  const filenames = diff.files.map((f) => f.filename);
  if (!(await isSafeToSend(filenames, prompt))) {
    log.info({ taskId }, '[candidate-shadow] input not cleared for a candidate — not run');
    return;
  }
  const implementers = await loadImplementerVendors(taskId);
  for (const key of config.candidates) {
    const candidate = resolveCandidate(key);
    if (!candidate || !isIndependentOfImplementers(candidate.vendor, implementers)) {
      log.info({ taskId, candidate: key }, '[candidate-shadow] candidate seat unmet — not run');
      continue;
    }
    // One candidate's failure must not cost the others their comparison.
    await shadowOne(key, candidate, args, current, config, reviewedAt).catch((err) =>
      log.warn(
        { taskId, candidate: key, failure: failureOf(err) },
        '[candidate-shadow] shadow run failed',
      ),
    );
  }
}

/**
 * Start the candidate shadows for one finished review. Returns at once and never
 * throws; with the default settings it does nothing.
 *
 * Skipped outside CLI mode (a `claude`/`codex` candidate must not reach a paid
 * API), for a diff with protected files, and when the input to screen is missing.
 * NOTE: An `agy` candidate runs on the saved Gemini API key, so it can be billed;
 * configuring one is the operator's choice and the daily cap still applies.
 *
 * @param args - Task, diff, sent text, current run and the asker / タスク・差分・本文・今の結果・問い合わせ関数
 */
export function startCandidateShadow(args: CandidateShadowArgs): void {
  try {
    const config = readCandidateShadowConfig();
    const { diffFingerprint, files } = args.diff;
    if (config.rate <= 0 || config.candidates.length === 0 || !diffFingerprint) return;
    if (files.length === 0 || !args.prompt) return;
    if (getAuxAiMode() !== 'cli' || classifyReviewDiff(files).kinds.protected) return;
    if (!isSampledForCandidates(args.taskId, diffFingerprint, config.rate)) return;
    // Copied now: the caller goes on to post-filter the result.
    const current = reviewerAnswers(args.current);
    const reviewedAt = new Date().toISOString();
    const job: Promise<void> = shadowAll(args, current, config, reviewedAt)
      .catch((err) =>
        log.warn({ taskId: args.taskId, failure: failureOf(err) }, '[candidate-shadow] failed'),
      )
      .finally(() => pending.delete(job));
    pending.add(job);
  } catch (err) {
    log.warn({ taskId: args.taskId, failure: failureOf(err) }, '[candidate-shadow] not started');
  }
}
