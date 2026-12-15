/**
 * Assistant Proposal Outcome
 *
 * `POST /assistant/proposal-outcome`: how a draft card ended, told by the client
 * and judged by the server against the proposal it stored (task 1806). The client
 * only says adopted or declined; whether the user edited is decided here by
 * comparing the stored proposal with the create request the server also kept.
 *
 * Mounted by assistant-intake.routes.ts; deliberately not a `*.routes.ts` file,
 * which the route barrel would register a second time.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordAction } from '../../services/assistant';
import {
  compareRoadmapProposal,
  compareTaskProposal,
  type ProposalOutcomeKind,
  type RoadmapProposal,
  type RoadmapStepProposal,
  type TaskProposal,
} from '../../services/assistant/preferences/proposal-outcome';

const logger = createLogger('assistant-proposal-outcome');

type Kind = 'task' | 'roadmap';
interface Stored {
  kind: Kind;
  proposal: TaskProposal | RoadmapProposal;
}
interface Outcome {
  kind: Kind;
  outcome: ProposalOutcomeKind;
  changed: string[];
  createdActionId?: number;
}

// NOTE: AssistantAction has no unique key on (proposal), so the read-then-write
// below runs one request at a time in this process, like preference-store does.
let chain: Promise<unknown> = Promise.resolve();

const parse = (text: string | null | undefined): Record<string, unknown> | null => {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

async function readProposal(proposalId: number): Promise<Stored | null> {
  const row = await prisma.assistantAction.findFirst({
    where: { id: proposalId, capabilityId: { in: ['task.draft', 'roadmap.draft'] } },
  });
  const proposal = parse(row?.resultJson)?.proposal;
  if (!row || !proposal || typeof proposal !== 'object') return null;
  return {
    kind: row.capabilityId === 'task.draft' ? 'task' : 'roadmap',
    proposal: proposal as TaskProposal | RoadmapProposal,
  };
}

/** The create request that followed the proposal, or null when none was recorded. */
async function readCreation(
  stored: Stored,
  proposalId: number,
  taskIds: number[],
): Promise<{ id: number; args: Record<string, unknown> } | null> {
  if (stored.kind === 'task') {
    const row = await prisma.assistantAction.findFirst({
      where: {
        capabilityId: 'task.create',
        status: 'executed',
        taskId: taskIds[0],
        id: { gt: proposalId },
      },
      orderBy: { id: 'asc' },
    });
    const args = parse(row?.argumentsJson);
    return row && args ? { id: row.id, args } : null;
  }
  const rows = await prisma.assistantAction.findMany({
    where: { capabilityId: 'roadmap.commit', status: 'executed', id: { gt: proposalId } },
    orderBy: { id: 'asc' },
  });
  for (const row of rows) {
    const made = parse(row.resultJson)?.taskIds;
    const args = parse(row.argumentsJson);
    if (args && Array.isArray(made) && taskIds.every((id) => made.includes(id))) {
      return { id: row.id, args };
    }
  }
  return null;
}

function judge(stored: Stored, args: Record<string, unknown>) {
  if (stored.kind === 'task') {
    return compareTaskProposal(stored.proposal as TaskProposal, args as never);
  }
  const sent = Array.isArray(args.sentSteps) ? (args.sentSteps as RoadmapStepProposal[]) : [];
  return compareRoadmapProposal(stored.proposal as RoadmapProposal, sent);
}

type Result =
  | { status: 200; body: Record<string, unknown> }
  | { status: 400 | 404 | 409; body: Record<string, unknown> };

async function handle(body: {
  proposalId: number;
  outcome: 'adopted' | 'declined';
  taskIds?: number[];
}): Promise<Result> {
  const stored = await readProposal(body.proposalId);
  if (!stored) return { status: 404, body: { success: false, error: 'proposal_not_found' } };

  const existing = await prisma.assistantAction.findFirst({
    where: {
      capabilityId: 'proposal.outcome',
      argumentsJson: JSON.stringify({ proposalId: body.proposalId }),
    },
  });
  const before = parse(existing?.resultJson) as Partial<Outcome> | null;
  // An adopted card stays adopted; a repeated decline is the same decline.
  if (existing && (before?.outcome !== 'declined' || body.outcome === 'declined')) {
    return {
      status: 200,
      body: { success: true, outcome: before?.outcome, actionId: existing.id, duplicate: true },
    };
  }

  let result: Outcome;
  if (body.outcome === 'declined') {
    result = { kind: stored.kind, outcome: 'declined', changed: [] };
  } else {
    if (!body.taskIds?.length) {
      return { status: 400, body: { success: false, error: 'task_ids_required' } };
    }
    const creation = await readCreation(stored, body.proposalId, body.taskIds);
    // Without the stored create request, "edited" would rest on the client's word.
    if (!creation) return { status: 409, body: { success: false, error: 'creation_not_found' } };
    const verdict = judge(stored, creation.args);
    result = { kind: stored.kind, ...verdict, createdActionId: creation.id };
  }

  // A decline later followed by the real creation is rewritten as the adoption.
  if (existing) {
    await prisma.assistantAction.update({
      where: { id: existing.id },
      data: { resultJson: JSON.stringify(result) },
    });
    return { status: 200, body: { success: true, outcome: result.outcome, actionId: existing.id } };
  }
  const actionId = await recordAction({
    capabilityId: 'proposal.outcome',
    status: 'executed',
    args: { proposalId: body.proposalId },
    result,
  });
  return { status: 200, body: { success: true, outcome: result.outcome, actionId } };
}

export const assistantProposalOutcomeRoutes = new Elysia().post(
  '/proposal-outcome',
  async ({ body, set }) => {
    const run = chain.then(() => handle(body));
    chain = run.catch(() => undefined);
    try {
      const out = await run;
      set.status = out.status;
      return out.body;
    } catch (err) {
      logger.error({ err }, 'proposal outcome failed');
      set.status = 500;
      return { success: false, error: 'outcome_failed' };
    }
  },
  {
    body: t.Object({
      proposalId: t.Integer({ minimum: 1 }),
      outcome: t.Union([t.Literal('adopted'), t.Literal('declined')]),
      taskIds: t.Optional(t.Array(t.Integer({ minimum: 1 }), { minItems: 1, maxItems: 20 })),
    }),
  },
);
