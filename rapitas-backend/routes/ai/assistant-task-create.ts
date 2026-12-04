/**
 * Assistant Task Create
 *
 * `POST /assistant/task-create`, the only way ラピ creates a task. Refuses
 * without the user's confirmation carried in the payload, and files the
 * criteria the user saw on the card.
 *
 * Split out of assistant-intake.routes.ts (task 1604), which was near 300
 * lines, when the create gained prerequisites and the supervisor-grade
 * draft's fixed criteria. Used by that router, so its path and every caller
 * stay the same; deliberately not a `*.routes.ts` file, which the route
 * barrel would register a second time.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { createTask } from '../../services/task/task-mutations';
import { setPrerequisites } from '../../services/task/task-dependencies';
import {
  assertCapabilityAllowed,
  recordAction,
  ConfirmationRequiredError,
} from '../../services/assistant';
import {
  splitByVerifier,
  descriptionForJury,
  normalizeCriteria,
  ACCEPTANCE_CRITERIA_REQUIRED,
} from '../../services/assistant/criteria-proposal';
import { FIXED_CRITERIA, withFixedCriteria } from '../../services/assistant/supervisor-draft';
import {
  completenessExtra,
  withoutCautionSection,
} from '../../services/assistant/supervisor-draft-criteria';
import { linkCompanionSource, type CompanionDb } from '../../services/companion';

const logger = createLogger('assistant-intake');

/** What the create needs beyond the database. */
export interface TaskCreateDeps {
  setPrerequisites: (
    taskId: number,
    ids: number[],
  ) => Promise<{ ok: true; ids: number[] } | { ok: false; code: string; message: string }>;
}

/**
 * Build the create route.
 *
 * @param deps - The prerequisite writer / 依存の書き込み
 * @returns The router / ルーター
 */
export function createAssistantTaskCreateRoutes(deps: TaskCreateDeps) {
  // No prefix of its own: it is mounted under assistant-intake's `/assistant`.
  return new Elysia().post(
    '/task-create',
    async ({ body, set }) => {
      // The gate. `confirmed` is carried in the payload rather than assumed
      // from the fact that a request arrived: a capability that changes data
      // has to be able to point at the moment a person agreed to it.
      try {
        assertCapabilityAllowed('task.create', { confirmed: body.confirmed });
      } catch (err) {
        if (err instanceof ConfirmationRequiredError) {
          // The most important row in the log: "ラピ wanted to do this and was
          // not allowed" exists nowhere else at all.
          await recordAction({
            capabilityId: 'task.create',
            status: 'refused',
            args: body.task,
            errorMessage: err.message,
          });
          set.status = 400;
          return { success: false, error: 'confirmation_required' };
        }
        throw err;
      }

      const supervisor = body.task.draftKind === 'supervisor';
      // Server-side, not left to the card: a task filed without criteria is
      // judged against nothing the user agreed to (`criteria_missing`).
      // Both arrays are read and re-split here by the server's own rules
      // (design 4.1 案1): which array a client used is not trusted, so the
      // person's checks never reach the jury's column, and an older client
      // sending everything as acceptanceCriteria is split the same way.
      const sent = [
        ...(body.task.acceptanceCriteria ?? []),
        ...(body.task.userAcceptanceChecks ?? []),
      ];
      // NOTE: a supervisor-grade draft always files the test-scope and the
      // 300-line criteria (task 1604), first so the ten-item cap never drops
      // them, even if the card lost them.
      // A task whose point is that every target was handled also files the two
      // completeness criteria (task 1744), whether or not the card kept them.
      const extra = supervisor
        ? completenessExtra({ title: body.task.title, description: body.task.description, sent })
        : [];
      const confirmedCriteria = normalizeCriteria(
        supervisor ? withFixedCriteria(sent, extra) : sent,
      );
      const split = splitByVerifier({
        title: body.task.title,
        // The standing cautions would make an errand read as software work.
        description:
          supervisor && body.task.description
            ? withoutCautionSection(body.task.description)
            : body.task.description,
        proposed: confirmedCriteria,
      });
      // The jury checks the fixed and added criteria by running tests and
      // counting lines; a wording rule that hands one to the person (掃除 reads
      // as an errand) is wrong for these.
      const fixed: string[] = supervisor ? [...FIXED_CRITERIA, ...extra] : [];
      const acceptanceCriteria = [
        ...fixed,
        ...split.acceptanceCriteria.filter((c) => !fixed.includes(c)),
      ];
      const userAcceptanceChecks = split.userAcceptanceChecks.filter((c) => !fixed.includes(c));
      const finalSplit = { acceptanceCriteria, userAcceptanceChecks };
      // NOTE: The jury reads the description verbatim, so a `## 完了条件`
      // checklist in it is cut to the jury's criteria and a line repeating a
      // person's check is dropped (review fix3 item 1). A description without
      // either is stored byte for byte.
      const description = body.task.description
        ? descriptionForJury(body.task.description, finalSplit, { section: 'ifPresent' })
        : undefined;
      if (confirmedCriteria.length === 0) {
        await recordAction({
          capabilityId: 'task.create',
          status: 'refused',
          args: body.task,
          errorMessage: ACCEPTANCE_CRITERIA_REQUIRED,
        });
        set.status = 400;
        return { success: false, error: ACCEPTANCE_CRITERIA_REQUIRED };
      }

      try {
        const task = await createTask(prisma, {
          title: body.task.title,
          themeId: body.task.themeId,
          status: 'todo',
          ...(description ? { description } : {}),
          ...(body.task.priority ? { priority: body.task.priority } : {}),
          ...(body.task.dueDate ? { dueDate: body.task.dueDate } : {}),
          ...(body.task.estimatedHours ? { estimatedHours: body.task.estimatedHours } : {}),
          // What "done" means, as the user approved it. Criteria nobody can
          // reach are a known source of endless verification bounce-backs, so
          // these are the ones that survived the confirmation card, not the
          // ones a model produced unseen.
          acceptanceCriteria,
          userAcceptanceChecks,
          companion: { origin: 'task_create' },
        });

        // The task is kept when its prerequisites are refused (a cycle, an id
        // that is gone): the person sees it filed and what failed, instead of
        // losing the whole draft to one bad dependency.
        let dependencyError: string | undefined;
        if (task && body.task.dependsOn && body.task.dependsOn.length > 0) {
          const result = await deps
            .setPrerequisites(task.id, body.task.dependsOn)
            .catch((err: unknown) => ({
              ok: false as const,
              code: 'failed',
              message: err instanceof Error ? err.message : String(err),
            }));
          if (!result.ok) dependencyError = result.message;
        }

        const actionId = await recordAction({
          capabilityId: 'task.create',
          status: 'executed',
          args: body.task,
          taskId: task?.id,
          result: {
            id: task?.id,
            acceptanceCriteria: acceptanceCriteria.length,
            userAcceptanceChecks: userAcceptanceChecks.length,
            ...(body.task.dependsOn ? { dependsOn: body.task.dependsOn } : {}),
            ...(dependencyError ? { dependencyError } : {}),
          },
        });
        if (task) {
          // Best-effort: the row exists either way; this only says which act
          // made it, and the act's own row already names the task.
          await linkCompanionSource(prisma as unknown as CompanionDb, [task.id], actionId).catch(
            (err: unknown) => logger.warn({ err, taskId: task.id }, 'companion source link failed'),
          );
        }

        return {
          success: true,
          id: task?.id,
          task,
          ...(dependencyError ? { dependencyError } : {}),
        };
      } catch (err) {
        await recordAction({
          capabilityId: 'task.create',
          status: 'failed',
          args: body.task,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        logger.error({ err }, 'assistant task creation failed');
        set.status = 500;
        return { success: false, error: 'create_failed' };
      }
    },
    {
      body: t.Object({
        confirmed: t.Boolean(),
        task: t.Object({
          title: t.String({ minLength: 1, maxLength: 500 }),
          // Required, not optional: ラピ never guesses a theme, so a request
          // without one is malformed rather than something to fill in here.
          themeId: t.Number(),
          description: t.Optional(t.String({ maxLength: 20000 })),
          priority: t.Optional(t.String({ maxLength: 20 })),
          dueDate: t.Optional(t.String()),
          estimatedHours: t.Optional(t.Number()),
          acceptanceCriteria: t.Optional(t.Array(t.String({ maxLength: 500 }), { maxItems: 10 })),
          userAcceptanceChecks: t.Optional(t.Array(t.String({ maxLength: 500 }), { maxItems: 10 })),
          dependsOn: t.Optional(t.Array(t.Integer({ minimum: 1 }), { maxItems: 50 })),
          draftKind: t.Optional(t.Literal('supervisor')),
        }),
      }),
    },
  );
}

export const assistantTaskCreateRoutes = createAssistantTaskCreateRoutes({ setPrerequisites });
