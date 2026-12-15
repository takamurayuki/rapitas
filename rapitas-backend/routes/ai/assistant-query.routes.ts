/**
 * Assistant Query Routes
 *
 * What ラピ can tell you: answers about the backlog, the surface she is
 * allowed to act on, and the record of what she has done.
 *
 * `POST /assistant/ask` has the model turn a question into a query and never
 * into an answer, so every number comes from the database. She can be asked
 * the wrong thing; she cannot be confidently wrong about how many there are.
 *
 * Reads only — nothing here writes anything but its own audit row (and, when
 * RAPITAS_AUX_SHADOW_LOCAL=1, the shadow log the intent router appends to).
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import {
  interpretQuestion,
  runTaskQuery,
  listRecentActions,
  recordAction,
  routeIntent,
  surveyBacklog,
  ASSISTANT_CAPABILITIES,
} from '../../services/assistant';
import { getDecisionList } from '../../services/supervision/decision-inbox-service';
import { MAX_TEXT_LENGTH, collectEvidence } from './assistant-intake.routes';
import type { EvidenceView } from '../../services/assistant/evidence';
import { isIntentShadowEnabled } from '../../services/assistant/shadow/intent-shadow';
import { readIntentShadowStats } from '../../services/assistant/shadow/intent-shadow-records';

/** Tasks in the supervision survey that get evidence (each costs a recall). */
const SUPERVISION_EVIDENCE_TASKS = 5;

export const assistantQueryRoutes = new Elysia({ prefix: '/assistant' })
  .post(
    '/ask',
    async ({ body }) => {
      const themes = await prisma.theme.findMany({
        select: { id: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });

      const read = await interpretQuestion(body.text, themes);
      if (!read) {
        await recordAction({
          capabilityId: 'task.query',
          status: 'failed',
          args: { text: body.text },
          errorMessage: 'could not interpret',
        });
        // Said plainly rather than answered with an empty list, which would
        // read as "there are none".
        return { success: true, available: false };
      }

      const [{ total, rows }, evidence] = await Promise.all([
        runTaskQuery(read.query),
        collectEvidence({ kind: 'status', text: body.text }),
      ]);

      await recordAction({
        capabilityId: 'task.query',
        status: 'executed',
        args: { text: body.text },
        result: { query: read.query, total },
      });

      // The query travels with the answer: if the question was misread, the
      // conditions on screen are what makes that visible.
      return {
        success: true,
        available: true,
        query: read.query,
        total,
        rows,
        unclear: read.unclear,
        // Past knowledge that bears on the question (task 1606); the counts above stay DB-only.
        evidence: evidence.view,
      };
    },
    {
      body: t.Object({
        text: t.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
      }),
    },
  )

  /**
   * What in the backlog is waiting for a person.
   *
   * No model in the path: every number is a count the database ran, so she
   * cannot be confidently wrong about how many tasks are stuck. The audit
   * row is recorded for the same reason the other reads record one — the
   * surface she is exercising should be visible even when it changes nothing.
   */
  .get('/supervision', async () => {
    const survey = await surveyBacklog();
    // Evidence for the first few distinct tasks only (task 1606); the rest are counted.
    const seen = new Map<
      number,
      { id: number; title: string; themeId: number | null; category: string }
    >();
    for (const f of survey.categories) {
      for (const t of f.tasks) {
        if (!seen.has(t.id)) seen.set(t.id, { ...t, category: f.category });
      }
    }
    const picked = [...seen.values()].slice(0, SUPERVISION_EVIDENCE_TASKS);
    const views = await Promise.all(
      picked.map((t) =>
        collectEvidence({
          kind: 'status',
          text: `${t.category}: ${t.title}`,
          taskId: t.id,
          themeId: t.themeId,
        }),
      ),
    );
    const byTask: Record<number, EvidenceView> = {};
    picked.forEach((t, i) => (byTask[t.id] = views[i].view));
    await recordAction({
      capabilityId: 'task.supervise',
      status: 'executed',
      args: {},
      result: {
        total: survey.total,
        byCategory: Object.fromEntries(survey.categories.map((c) => [c.category, c.total])),
      },
    });
    // "判断が必要なものは？" is answered from the decision inbox. Best-effort: the
    // survey above must still be returned if the inbox read fails (e.g. gh is down).
    const decisions = await getDecisionList().catch(() => null);
    return {
      success: true,
      ...survey,
      evidence: { byTask, omitted: seen.size - picked.length },
      decisions,
    };
  })

  /**
   * Where a sentence should go.
   *
   * Decides only; the destination does the work and asks for its own
   * confirmation if it needs one. An answer of `routed: false` is a real
   * answer — she will not guess, and the tabs are still there.
   */
  .post(
    '/route',
    async ({ body }) => {
      // NOTE: acceptsIntents (task 1604) lets the web ask for the status,
      // reply and operate cards; a client that omits it (mobile) is routed
      // exactly as before.
      const routed = await routeIntent(body.text, body.hasOpenTask ?? false, body.acceptsIntents);
      await recordAction({
        capabilityId: 'assistant.route',
        status: routed ? 'executed' : 'refused',
        args: {
          text: body.text,
          hasOpenTask: body.hasOpenTask ?? false,
          ...(body.acceptsIntents ? { acceptsIntents: body.acceptsIntents } : {}),
        },
        ...(routed ? { result: routed } : { errorMessage: 'no destination' }),
      });
      return routed ? { success: true, routed: true, ...routed } : { success: true, routed: false };
    },
    {
      body: t.Object({
        text: t.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
        hasOpenTask: t.Optional(t.Boolean()),
        acceptsIntents: t.Optional(t.Array(t.String({ maxLength: 20 }), { maxItems: 10 })),
      }),
    },
  )

  /** How often the local model's intent label matched the CLI's (shadow run). */
  .get('/shadow/intent', async () => ({
    success: true,
    enabled: isIntentShadowEnabled(),
    denominator: 'compared',
    ...(await readIntentShadowStats()),
  }))

  .get('/capabilities', () => ({ success: true, capabilities: ASSISTANT_CAPABILITIES }))

  /** What ラピ has been asked to do lately, so the record is not write-only. */
  .get('/actions', async ({ query }) => ({
    success: true,
    capabilities: ASSISTANT_CAPABILITIES,
    actions: await listRecentActions(query.limit ? Number(query.limit) : undefined),
  }));

export default assistantQueryRoutes;
