/**
 * BounceRate
 *
 * Bounces per completed phase for today (JST), against the seven days before,
 * so "差し戻しは減っている？" gets a direction and the numbers behind it.
 *
 * Pure: the caller reads the transitions. Not responsible for the weekly
 * loop metrics (`services/self-improvement/loop-metrics.ts`), whose cause set
 * it reuses so the two cannot drift apart.
 */
import { BOUNCE_CAUSES } from '../../self-improvement/loop-metrics';
import { summarizeBounces, toBounceItem } from '../../self-improvement/bounce-breakdown';
import {
  summarizeCodeChange,
  type CodeChangeBreakdown,
  type ImplementerRun,
} from '../../workflow/code-change-record/bounce-attribution';
import type { StatusTransition } from './status-source';

// NOTE: No daily "bounces per phase" definition exists in the repository to
// check against. This is the operator's (task 1604 question answer 7, with
// the adopted criterion's verify_repair and ci_repair): phase_completed:*
// over exactly these five causes, today in JST. The weekly loop metrics count
// more (research critics, exhausted plan critic); those are listed in the
// definition as not counted, so the two numbers can be told apart.

/** Causes counted as one bounce, exactly as confirmed. */
export const BOUNCE_NUMERATOR_CAUSES: readonly string[] = [
  'verify_repair',
  'ci_repair',
  'requirement_evidence_replan',
  'adversarial_review_failed',
  'plan_critic_failed',
];

/** Causes the weekly metrics count and this rate does not. */
export const WEEKLY_ONLY_CAUSES: readonly string[] = BOUNCE_CAUSES.filter(
  (c) => !BOUNCE_NUMERATOR_CAUSES.includes(c),
);

/** Cause prefix of one completed phase. */
export const PHASE_COMPLETED_PREFIX = 'phase_completed:';

/** Fewest completed phases a window needs before its rate is compared. */
export const MIN_PHASES = 5;

/** Days in the comparison baseline. */
export const BASELINE_DAYS = 7;

const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 3_600_000;

/** The sentence shown with every answer, so the number can be read. */
export const DEFINITION = `段階1つあたりの差し戻し数 = 差し戻しの遷移（${BOUNCE_NUMERATOR_CAUSES.join('、')}）の数 ÷ 段階を終えた遷移（${PHASE_COMPLETED_PREFIX}*）の数。期間は当日（JST）、比較の基準は前の${BASELINE_DAYS}日間。どちらかの段階数が${MIN_PHASES}未満なら判断しない。週次集計にだけある ${WEEKLY_ONLY_CAUSES.join('、')} は数えない。`;

/** One window's counts. */
export interface BounceWindow {
  bounces: number;
  phases: number;
  /** bounces / phases, or null when phases is below {@link MIN_PHASES}. */
  rate: number | null;
  /** `bounces` split by the previous implementer run; null when runs were not read. */
  codeChange: CodeChangeBreakdown | null;
}

/** Whether bounces per phase went down. */
export type BounceDirection = 'down' | 'up' | 'flat' | 'insufficient';

export interface BounceRate {
  today: BounceWindow;
  baseline: BounceWindow;
  direction: BounceDirection;
  definition: string;
  /** Today's bounce kinds, most frequent first, at most three. */
  topKinds: Array<{ kind: string; count: number }>;
  since: Date;
}

/**
 * Midnight JST of the day `now` falls in.
 *
 * @param now - Any instant / 基準時刻
 * @returns The start of that JST day / JSTの当日0時
 */
export function jstDayStart(now: Date): Date {
  const shifted = now.getTime() + JST_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - JST_OFFSET_MS);
}

/**
 * When the transitions this needs begin: the start of the baseline.
 *
 * @param now - Current time / 現在時刻
 * @returns The earliest instant to read / 読み始める時刻
 */
export function bounceRateSince(now: Date): Date {
  return new Date(jstDayStart(now).getTime() - BASELINE_DAYS * DAY_MS);
}

function windowOf(
  rows: StatusTransition[],
  runs: ImplementerRun[] | null,
  inWindow: (at: Date) => boolean,
): BounceWindow {
  const bounced = rows.filter((r) => r.cause && BOUNCE_NUMERATOR_CAUSES.includes(r.cause));
  const phases = rows.filter((r) => r.cause?.startsWith(PHASE_COMPLETED_PREFIX)).length;
  return {
    bounces: bounced.length,
    phases,
    rate: phases >= MIN_PHASES ? bounced.length / phases : null,
    codeChange: runs ? summarizeCodeChange(bounced, runs, inWindow) : null,
  };
}

/**
 * Compute today's bounces per phase and whether it went down.
 *
 * @param rows - Transitions since {@link bounceRateSince} (any order, any cause) / 遷移
 * @param now - Current time / 現在時刻
 * @param runs - Implementer runs, or null when they could not be read / 実装の実行
 * @returns Both windows, the direction and the definition / 当日と基準の集計
 */
export function computeBounceRate(
  rows: StatusTransition[],
  now: Date,
  runs: ImplementerRun[] | null = null,
): BounceRate {
  const todayStart = jstDayStart(now).getTime();
  const since = bounceRateSince(now);
  const inRange = rows.filter((r) => r.createdAt.getTime() >= since.getTime());
  const todayRows = inRange.filter((r) => r.createdAt.getTime() >= todayStart);
  const baseRows = inRange.filter((r) => r.createdAt.getTime() < todayStart);
  const today = windowOf(todayRows, runs, (at) => {
    const t = at.getTime();
    return t >= todayStart && t <= now.getTime();
  });
  const baseline = windowOf(baseRows, runs, (at) => {
    const t = at.getTime();
    return t >= since.getTime() && t < todayStart;
  });

  let direction: BounceDirection = 'insufficient';
  if (today.rate !== null && baseline.rate !== null) {
    const diff = today.rate - baseline.rate;
    direction = Math.abs(diff) < 1e-9 ? 'flat' : diff < 0 ? 'down' : 'up';
  }

  const items = todayRows
    .filter((r) => r.cause && BOUNCE_NUMERATOR_CAUSES.includes(r.cause))
    .map((r) => toBounceItem(r.metadata, r.taskId));
  const kinds = summarizeBounces(items).bounceKinds as Record<string, number>;
  const topKinds = Object.entries(kinds)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
    .slice(0, 3);

  return { today, baseline, direction, definition: DEFINITION, topKinds, since };
}
