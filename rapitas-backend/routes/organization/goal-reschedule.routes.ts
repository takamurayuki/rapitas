/**
 * goal-reschedule routes
 *
 * Read this week's reschedule draft of a goal and confirm it. The rules live in
 * services/goals/goal-reschedule-confirm. Confirm accepts only the person's own
 * screen (X-Rapitas-Source: ui), like milestone confirmation; the header is
 * self-declared, not authentication.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { AppError, NotFoundError, ValidationError } from '../../middleware/error-handler';
import { humanSourceLabel } from '../../utils/common/human-source';
import { isValidEntityId } from '../../utils/common/id-validation';
import { confirmDraft, loadCurrentDraft } from '../../services/goals/goal-reschedule-confirm';

function entityId(raw: string): number {
  if (!isValidEntityId(raw)) throw new ValidationError('無効なIDです');
  return Number(raw);
}

const goalRescheduleRoutes = new Elysia({ prefix: '/goals' })
  /** The draft that can be confirmed now, or null. */
  .get(
    '/:id/reschedule',
    async ({ params }) => {
      const id = entityId(params.id);
      const goal = await prisma.project.findFirst({ where: { id }, select: { id: true } });
      if (!goal) throw new NotFoundError('ゴールが見つかりません');
      return { draft: await loadCurrentDraft(id, new Date()) };
    },
    { params: t.Object({ id: t.String() }) },
  )

  /** Apply the draft: every listed due date changes, or none. */
  .post(
    '/:id/reschedule/:draftId/confirm',
    async ({ params, headers }) => {
      // Before any read: an unmarked caller learns nothing about the draft.
      if (!humanSourceLabel(headers['x-rapitas-source'], { ui: 'ui' })) {
        throw new AppError(
          403,
          '道のりの組み直しは、本人が画面で確定する必要があります',
          'reschedule_requires_user',
        );
      }
      return confirmDraft(entityId(params.id), entityId(params.draftId), new Date());
    },
    { params: t.Object({ id: t.String(), draftId: t.String() }) },
  );

export default goalRescheduleRoutes;
