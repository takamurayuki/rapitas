/**
 * review-viewpoints/viewpoint-proposals
 *
 * Files a wording candidate for a stalled viewpoint type into the existing
 * PromptEvolution approval flow, and reads approved wordings (task 1586). The
 * statuses are its own, so role addenda, comparisons and auto-approval never
 * pick these rows up. No AI call.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { VIEWPOINT_PROMPT_PREFIX, type ViewpointObservation } from './viewpoint-catalog';
import { describeViewpoint } from './viewpoint-select';
import type { StalledViewpoint } from './viewpoint-stats';
import { withViewpointLock } from './viewpoint-store';

const log = createLogger('self-improvement:review-viewpoints');

const REPROPOSE_AFTER_MS = 14 * 86_400_000;
const MAX_PER_RUN = 3;
const MAX_TEXT = 600;

/**
 * Approved wordings by type id; empty when they cannot be read.
 *
 * @returns Wording per type / 型ごとの承認済み文言
 */
export async function readApprovedViewpointProbes(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const rows = await prisma.promptEvolution.findMany({
      where: { status: 'viewpoint_approved' },
      orderBy: { id: 'desc' },
      select: { basePromptKey: true, afterPrompt: true },
    });
    for (const r of rows) {
      const typeId = r.basePromptKey?.slice(VIEWPOINT_PROMPT_PREFIX.length) ?? '';
      if (typeId && !out.has(typeId) && r.afterPrompt.trim()) out.set(typeId, r.afterPrompt.trim());
    }
  } catch (err) {
    log.warn({ err }, '[review-viewpoints] Approved wordings unavailable');
  }
  return out;
}

/**
 * File at most three candidates; a type with a waiting or recent one is skipped.
 *
 * @param stalled - Stalled types / 再発が減らない型
 * @param observations - Findings, oldest first / 指摘（古い順）
 * @param now - Current time / 現在時刻
 * @returns How many were filed / 起票件数
 */
export function proposeStalledViewpoints(
  stalled: readonly StalledViewpoint[],
  observations: readonly ViewpointObservation[],
  now: Date,
): Promise<number> {
  return withViewpointLock(async () => {
    if (stalled.length === 0) return 0;
    const approved = await readApprovedViewpointProbes();
    let filed = 0;
    for (const s of stalled) {
      if (filed >= MAX_PER_RUN) break;
      const basePromptKey = `${VIEWPOINT_PROMPT_PREFIX}${s.typeId}`;
      const prior = await prisma.promptEvolution.findMany({
        where: { basePromptKey },
        select: { status: true, createdAt: true },
      });
      const busy = prior.some(
        (r) =>
          r.status === 'viewpoint_proposed' ||
          now.getTime() - r.createdAt.getTime() < REPROPOSE_AFTER_MS,
      );
      if (busy) continue;
      const mine = observations.filter((o) => o.typeId === s.typeId);
      const latest = mine[mine.length - 1];
      if (!latest) continue;
      const { name, probe } = describeViewpoint(s.typeId, mine, approved);
      const text = `${probe.ja}\n直近の指摘: ${latest.text}`.slice(0, MAX_TEXT);
      await prisma.promptEvolution.create({
        data: {
          basePromptKey,
          category: `観点: ${name}`,
          reason: `再発が減っていません（直近14日 ${s.recurred}/${s.injected}、前の14日 ${s.previousRecurred}/${s.previousInjected}）`,
          evidenceJson: JSON.stringify(s),
          beforePrompt: probe.ja,
          afterPrompt: text,
          improvement: text.split('\n')[0]!.slice(0, 200),
          status: 'viewpoint_proposed',
        },
      });
      filed++;
    }
    return filed;
  });
}
