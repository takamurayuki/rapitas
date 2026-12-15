/**
 * Assistant Intake Routes
 *
 * Making tasks: what the user said, read into a proposal, and the confirmed
 * creation that follows.
 *
 * Every route across the assistant names a capability declared in
 * `services/assistant/capabilities.ts` and is checked against it, so what
 * ラピ can do is a list someone wrote down rather than whatever the REST API
 * happens to expose.
 *
 * `POST /assistant/task-draft` proposes and writes nothing but its own audit
 * row. `POST /assistant/task-create` is the only way ラピ creates a task, and
 * refuses without the user's confirmation carried in the payload.
 *
 * Every draft carries proposed completion criteria and every create must send
 * at least one back (companion design stage 1): the criteria the user saw on
 * the card are what the jury later judges against. A created task is
 * accompanied from the start — its TaskCompanion row is written in the same
 * insert.
 *
 * Clearing tasks away is in `assistant-cleanup.routes.ts`; questions and the
 * audit trail are in `assistant-query.routes.ts`.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  buildTaskDraft,
  readTaskIntent,
  assertCapabilityAllowed,
  recordAction,
} from '../../services/assistant';
import {
  proposeCriteria,
  reviewCriteria,
  MAX_CRITERIA,
  MAX_CRITERION_LENGTH,
} from '../../services/assistant/criteria-proposal';
import { buildSupervisorDraft } from '../../services/assistant/supervisor-draft';
import { createPrismaStatusSource } from '../../services/assistant/status';
import { assistantTaskCreateRoutes } from './assistant-task-create';
import { assistantProposalOutcomeRoutes } from './assistant-proposal-outcome';
import { summarizeTaskProposal } from '../../services/assistant/preferences/proposal-outcome';
import {
  gatherDecisionEvidence,
  toEvidenceView,
  wrapEvidenceForPrompt,
  type DecisionTarget,
  type EvidenceBundle,
  type EvidenceView,
} from '../../services/assistant/evidence';

const logger = createLogger('assistant-intake');

/**
 * Keeps a stray paste from turning into a parse of a whole document.
 *
 * Shared with the other assistant routers, which take free text on the same
 * terms.
 */
export const MAX_TEXT_LENGTH = 2000;

/**
 * Gather past-knowledge evidence for a ラピ decision without ever failing the
 * caller: a failed gather is reported as `unavailable`, never as `根拠なし`.
 * Shared with assistant-query.routes.ts.
 *
 * @param target - Decision target. / 判断の対象
 * @returns Bundle (null on failure) and its wire view. / 根拠と画面用の形
 */
export async function collectEvidence(
  target: DecisionTarget,
): Promise<{ bundle: EvidenceBundle | null; view: EvidenceView }> {
  try {
    const bundle = await gatherDecisionEvidence(target);
    return { bundle, view: toEvidenceView(bundle, new Date()) };
  } catch (err) {
    logger.warn({ err }, 'evidence unavailable');
    return { bundle: null, view: { status: 'unavailable', needsHuman: false, items: [] } };
  }
}

export const assistantIntakeRoutes = new Elysia({ prefix: '/assistant' })
  .post(
    '/task-draft',
    async ({ body }) => {
      const themes = await prisma.theme.findMany({
        // The description is what lets a theme be chosen by what it is for
        // rather than by its name appearing in the sentence.
        select: { id: true, name: true, description: true },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });

      // Read the intent first. Pattern matching is the fallback, not the
      // plan: it can only find a theme whose name was said out loud, which
      // makes it a form with guessed fields rather than an assistant that
      // understood anything.
      // Past knowledge first (task 1606) so the model reads it as data; it
      // never blocks the draft.
      const evidence = await collectEvidence({ kind: 'task_draft', text: body.text });
      const understood = await readTaskIntent(
        body.text,
        themes,
        evidence.bundle?.status === 'ok' ? wrapEvidenceForPrompt(evidence.bundle.text) : undefined,
      );
      const read = understood ?? buildTaskDraft(body.text, themes);
      const source = understood ? 'intent' : 'patterns';
      // The card must always have 3〜7 criteria to confirm (design 段B): the
      // pattern reader proposes none, and the model may return fewer. What
      // ラピ adds is flagged per item, and the fallback as a whole, so the
      // card can say it is only a starting point. Each item says who checks
      // it; the whole is scored by spec-quality-checker.
      const proposed = proposeCriteria({
        title: read.title || body.text,
        proposed: understood?.acceptanceCriteria,
        description: read.description,
      });
      // The supervisor-grade sections (task 1604): purpose, background facts
      // from the database, steps, out of scope, cautions, the two fixed
      // criteria, similar tasks and a dependency and priority proposal. A
      // failed read leaves the plain draft, which still files.
      const supervisor = await buildSupervisorDraft(createPrismaStatusSource(), {
        text: body.text,
        title: read.title || body.text,
        doItems: understood?.doItems ?? [],
        outOfScope: understood?.outOfScope ?? [],
        proposedCriteria: proposed.criteria,
      }).catch((err: unknown) => {
        logger.warn({ err }, 'supervisor draft unavailable');
        return null;
      });
      const draft = {
        ...read,
        acceptanceCriteria: proposed.criteria,
        acceptanceCriteriaFallback: proposed.fallback,
        acceptanceCriteriaItems: proposed.items,
        criteriaQuality: proposed.quality,
        ...(supervisor ? { supervisor } : {}),
        evidence: evidence.view,
      };

      // Recorded although nothing changed. "ラピ suggested this" belongs in
      // the trail, and a proposal the user walked away from leaves no other
      // trace anywhere.
      const proposalId = await recordAction({
        capabilityId: 'task.draft',
        status: 'proposed',
        args: { text: body.text },
        result: {
          source,
          title: draft.title,
          themeId: draft.themeId,
          missing: draft.missing,
          // What the card shows, so the user's edits can be told from ラピ's text
          // later (task 1806). Kept unmasked like `args.text` above.
          proposal: summarizeTaskProposal(draft, supervisor),
          criteria: draft.acceptanceCriteria.length,
          criteriaFallback: draft.acceptanceCriteriaFallback,
          criteriaSupplemented: proposed.supplemented,
          criteriaScore: proposed.quality.score,
          evidence: { status: evidence.view.status, refs: evidence.view.items.map((i) => i.ref) },
          supervisor: supervisor
            ? {
                similar: supervisor.similar.map((x) => x.id),
                dependsOn: supervisor.dependsOn.map((x) => x.id),
              }
            : null,
        },
      });

      // The UI says which reader produced this, because a fallback draft is
      // visibly weaker and the user should know why before trusting it.
      // `proposalId` is how the client reports the outcome; absent when the
      // audit row could not be stored.
      return { success: true, source, draft: proposalId ? { ...draft, proposalId } : draft };
    },
    {
      body: t.Object({
        text: t.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
      }),
    },
  )

  // The confirmed create lives in assistant-task-create.ts (task 1604).
  .use(assistantTaskCreateRoutes)
  // How a draft ended: adopted, edited or declined (task 1806).
  .use(assistantProposalOutcomeRoutes)

  .post(
    '/criteria/review',
    ({ body }) => {
      // Read-only and called after each edit on a confirmation card, so the
      // tags and score it shows are the server's (the same rules the create
      // and commit split by). No audit row: an edit is not an act, and the
      // confirmed create/commit records what was finally agreed.
      assertCapabilityAllowed('criteria.review', { confirmed: false });
      const review = reviewCriteria({
        title: body.title,
        description: body.description,
        proposed: body.criteria,
      });
      return { success: true, ...review };
    },
    {
      body: t.Object({
        title: t.String({ minLength: 1, maxLength: 500 }),
        description: t.Optional(t.String({ maxLength: 20000 })),
        criteria: t.Array(t.String({ maxLength: MAX_CRITERION_LENGTH }), {
          maxItems: MAX_CRITERIA,
        }),
      }),
    },
  );

export default assistantIntakeRoutes;
