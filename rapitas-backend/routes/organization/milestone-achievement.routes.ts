/**
 * milestone-achievement routes
 *
 * The only way a milestone (節目) becomes `reached`: the person ticks every
 * agreed criterion and writes why (POST /milestones/:id/confirm). Reopening
 * undoes it. The rules live in services/goals/milestone-achievement; PATCH
 * /milestones/:id cannot set `reached` on its own.
 *
 * Confirm accepts only the person's own screen (X-Rapitas-Source: ui). Decided
 * 2026-12-23: Rapi and agents must not confirm on their behalf, so `operator` is
 * refused here too. The header is self-declared, not authentication.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../middleware/error-handler';
import { humanSourceLabel } from '../../utils/common/human-source';
import { isValidEntityId } from '../../utils/common/id-validation';
import {
  checkConfirmation,
  milestoneReopenedEvent,
  parseMilestoneCriteria,
  toMilestoneView,
} from '../../services/goals';

const REFUSAL_MESSAGES: Record<string, string> = {
  milestone_criteria_required: '達成条件が決まっていない節目は、達成を確認できません',
  milestone_criteria_unchecked: 'すべての達成条件を確認してください',
  milestone_criteria_changed: '達成条件が変わりました。開き直してから確認してください',
  milestone_evidence_required: '達成の根拠を書いてください',
  milestone_already_reached: 'この節目はすでに達成済みです',
};

async function loadMilestone(rawId: string) {
  if (!isValidEntityId(rawId)) throw new ValidationError('無効なIDです');
  const milestone = await prisma.milestone.findUnique({ where: { id: Number(rawId) } });
  if (!milestone) throw new NotFoundError('節目が見つかりません');
  return milestone;
}

const milestoneAchievementRoutes = new Elysia({ prefix: '/milestones' })
  /** Confirm the milestone as reached, with every criterion checked and the evidence. */
  .post(
    '/:id/confirm',
    async ({ params, body, headers }) => {
      // Before the read: an unmarked caller learns nothing about the milestone.
      if (!humanSourceLabel(headers['x-rapitas-source'], { ui: 'ui' })) {
        throw new AppError(
          403,
          '節目の達成は、本人が画面で確認する必要があります',
          'milestone_confirm_requires_user',
        );
      }
      const milestone = await loadMilestone(params.id);
      const verdict = checkConfirmation({
        status: milestone.status,
        criteria: parseMilestoneCriteria(milestone.acceptanceCriteria),
        checkedCriteria: body.checkedCriteria,
        evidence: body.evidence,
      });
      if (!verdict.ok) throw new ConflictError(REFUSAL_MESSAGES[verdict.code], verdict.code);
      const updated = await prisma.milestone.update({
        where: { id: milestone.id },
        data: { status: 'reached', evidence: verdict.evidence, reachedAt: new Date() },
      });
      return toMilestoneView(updated);
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        checkedCriteria: t.Array(t.String({ maxLength: 500 }), { maxItems: 10 }),
        evidence: t.String({ maxLength: 5000 }),
      }),
    },
  )

  /** Undo a confirmation: the milestone is open again and its evidence is cleared. */
  .post(
    '/:id/reopen',
    async ({ params }) => {
      const milestone = await loadMilestone(params.id);
      const update = prisma.milestone.update({
        where: { id: milestone.id },
        data: { status: 'open', evidence: null, reachedAt: null },
      });
      // NOTE: Only an undone reach is recorded (outcome quality counts these);
      // update and record share one transaction so neither exists without the other.
      if (milestone.status !== 'reached') return toMilestoneView(await update);
      const [updated] = await prisma.$transaction([
        update,
        prisma.timelineEvent.create({ data: milestoneReopenedEvent(milestone) }),
      ]);
      return toMilestoneView(updated);
    },
    { params: t.Object({ id: t.String() }) },
  );

export default milestoneAchievementRoutes;
