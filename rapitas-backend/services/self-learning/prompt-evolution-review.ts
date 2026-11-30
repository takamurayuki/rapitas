/**
 * prompt-evolution-review
 *
 * The human side of the prompt-evolution pipeline: listing the rows awaiting
 * review and approving or rejecting them. Covers role addenda (`proposed`) and
 * review-viewpoint wording candidates (`viewpoint_proposed`, task 1586).
 * Generation and injection of role addenda stay in prompt-evolution-worker.ts.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';

const log = createLogger('self-learning:prompt-evolution-worker');

/**
 * Parse a row's evidenceJson into a mutable object. Unreadable evidence
 * yields an empty object so the caller's stamps are never lost to a parse error.
 *
 * @param raw - Stored evidenceJson. / 保存済みの証跡JSON
 * @returns Parsed object, or {} when unusable. / パース結果
 */
export function parseEvidence(raw: string | null): Record<string, unknown> {
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    /* unreadable evidence — start fresh rather than dropping the stamp */
  }
  return {};
}

function withApprovedAt(raw: string | null): string {
  return JSON.stringify({ ...parseEvidence(raw), approvedAt: new Date().toISOString() });
}

/**
 * Approve or reject a proposed evolution. Approving retires any previously
 * approved addendum for the same role (exactly one active addendum per role,
 * so the injected guidance never stacks unboundedly). A viewpoint candidate
 * keeps its own statuses, so no role path ever reads it.
 *
 * @param id - PromptEvolution row id. / 対象ID
 * @param approved - true=approve, false=reject. / 承認するか
 * @returns Whether the row existed and was updated. / 更新できたか
 */
export async function reviewProposal(id: number, approved: boolean): Promise<boolean> {
  const row = await prisma.promptEvolution.findUnique({
    where: { id },
    select: { id: true, status: true, basePromptKey: true, evidenceJson: true },
  });
  if (!row || (row.status !== 'proposed' && row.status !== 'viewpoint_proposed')) return false;
  const viewpoint = row.status === 'viewpoint_proposed';

  if (approved && row.basePromptKey) {
    await prisma.promptEvolution.updateMany({
      where: {
        basePromptKey: row.basePromptKey,
        status: { in: viewpoint ? ['viewpoint_approved'] : ['approved', 'completed'] },
      },
      data: { status: 'superseded' },
    });
  }
  // approvedAt anchors the post-approval measurement window
  // (prompt-evolution-settle.ts) — without it the loop never closes.
  const evidence = approved ? withApprovedAt(row.evidenceJson) : undefined;
  const approvedStatus = viewpoint ? 'viewpoint_approved' : 'approved';
  await prisma.promptEvolution.update({
    where: { id },
    data: {
      status: approved ? approvedStatus : 'rejected',
      ...(evidence ? { evidenceJson: evidence } : {}),
    },
  });
  log.info({ id, approved }, '[prompt-evolution] Proposal reviewed');
  return true;
}

/**
 * List proposals awaiting human review (for the /system-prompts page).
 *
 * @returns Waiting rows, oldest first. / 承認待ち一覧
 */
export async function listProposals() {
  return prisma.promptEvolution.findMany({
    where: { status: { in: ['proposed', 'viewpoint_proposed'] } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      basePromptKey: true,
      category: true,
      reason: true,
      afterPrompt: true,
      createdAt: true,
    },
  });
}
