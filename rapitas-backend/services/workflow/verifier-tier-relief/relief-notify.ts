/**
 * relief-notify
 *
 * Renders the below-tier relief ledger (per-tier pass / problem rows shared by
 * the daily report and the notice) and sends the one-time per-tier comparison
 * once standard verifiers have passed more than
 * STANDARD_PASS_COMPARISON_THRESHOLD times (task 1589). Never throws to its
 * callers. Not responsible for aggregation (relief-ledger.ts).
 */
import { createLogger } from '../../../config/logger';
import {
  KINDS,
  STANDARD_PASS_COMPARISON_THRESHOLD,
  loadTierLedger,
  type TierBucket,
  type TierLedger,
  type TierProblemKind,
} from './relief-ledger';

const log = createLogger('workflow:verifier-tier-relief');

/** Timeline event marking that the comparison was sent (it is sent once). */
export const TIER_COMPARISON_NOTIFIED_EVENT = 'verifier_tier_comparison_notified' as const;

/** Title of the comparison notification (also its duplicate guard). */
export const TIER_COMPARISON_TITLE = '検証の格の比較（standard の合格が30件を超えました）';

const KIND_LABELS: Record<TierProblemKind, string> = {
  jury: '差分レビュー',
  ci: 'CI',
  requirement: '要件の見直し',
  postMerge: '完了後の懸念',
  blockedAfterProceed: '進めた後のブロック',
};

const pct = (rate: number | null) => (rate === null ? '-' : `${Math.round(rate * 1000) / 10}%`);

/**
 * Render the per-tier rows (one line per tier) shared by the report and the notice.
 *
 * @param ledger - The ledger / 集計
 * @returns Markdown table lines / 表の行
 */
export function renderTierRows(ledger: TierLedger): string[] {
  const head = `| 格 | 合格 | 問題あり | 割合 | ${KINDS.map((k) => KIND_LABELS[k]).join(' | ')} |`;
  const sep = `| ${['---', '---', '---', '---', ...KINDS.map(() => '---')].join(' | ')} |`;
  const row = (label: string, b: TierBucket) =>
    `| ${label} | ${b.proceeded} | ${b.withProblem} | ${pct(b.rate)} | ${KINDS.map((k) => b.byKind[k]).join(' | ')} |`;
  const tiers = Object.keys(ledger.byTier).sort();
  return [
    head,
    sep,
    ...tiers.map((t) => row(t, ledger.byTier[t])),
    row('格が下で緩和した回', ledger.belowTierRelieved),
  ];
}

/**
 * Send the per-tier comparison once, when standard verifiers passed more than
 * the threshold. Never throws.
 *
 * @param ledger - Pre-loaded ledger (loaded when omitted) / 集計（省略時は読み込む）
 * @returns True when the notice was sent now / 今回送ったか
 */
export async function notifyTierComparisonIfDue(ledger?: TierLedger | null): Promise<boolean> {
  try {
    const l = ledger === undefined ? await loadTierLedger() : ledger;
    if (!l || l.standardProceeded <= STANDARD_PASS_COMPARISON_THRESHOLD) return false;
    const { prisma } = await import('../../../config/database');
    const already = await prisma.timelineEvent.findFirst({
      where: { eventType: TIER_COMPARISON_NOTIFIED_EVENT },
      select: { id: true },
    });
    const sameTitle = await prisma.notification.findFirst({
      where: { type: 'daily_report', title: TIER_COMPARISON_TITLE },
      select: { id: true },
    });
    if (already || sameTitle) return false;
    const rates = Object.entries(l.byTier)
      .map(([tier, b]) => `${tier} ${b.withProblem}/${b.proceeded}（${pct(b.rate)}）`)
      .join(' / ');
    const message = `格ごとの合格後の問題の割合: ${rates}`;
    const reportMarkdown = [`# ${TIER_COMPARISON_TITLE}`, '', ...renderTierRows(l), ''].join('\n');
    const { createNotification } = await import('../../communication/notification-service');
    await createNotification({
      type: 'daily_report',
      title: TIER_COMPARISON_TITLE,
      message,
      link: '/agents/daily-report',
      metadata: { kind: 'verifier_tier_comparison', ledger: l, reportMarkdown },
    });
    const { appendEvent } = await import('../../memory/timeline');
    await appendEvent({
      eventType: TIER_COMPARISON_NOTIFIED_EVENT,
      actorType: 'system',
      payload: { standardProceeded: l.standardProceeded, byTier: l.byTier },
    });
    return true;
  } catch (err) {
    log.warn({ err }, '[tier-relief] tier comparison notice failed');
    return false;
  }
}
