/**
 * screen-design-rule-store
 *
 * Reads and writes design-rule proposals as ActivityLog rows. Not a
 * notification: a person can delete those, and a proposed comment must stay
 * recorded so it is never proposed again. Not responsible for making or
 * reviewing proposals.
 */
import { readQuestionMetadata } from '../question-kind-resolver';

/** The ActivityLog action of a proposal row. */
export const PROPOSAL_ACTION = 'screen_design_rule_proposal';
/** The ActivityLog action written together with the task an approval files. */
export const FILED_TASK_ACTION = 'screen_design_rule_filed';

/** A copy of one note, so the proposal stays readable after its task is deleted. */
export interface ProposalEvidence {
  id: string;
  taskId: number;
  taskTitle: string;
  text: string;
  elements: { tag: string; text: string }[];
}

/** What is stored for one proposal. */
export interface ProposalData {
  repoKey: string;
  rule: string;
  docPath: string;
  evidence: ProposalEvidence[];
  themeId: number | null;
  workingDirectory: string | null;
  status: 'pending' | 'approved' | 'rejected';
  filedTaskId: number | null;
}

/** A stored proposal. */
export interface DesignRuleProposal extends ProposalData {
  id: number;
  workspaceId: number | null;
  createdAt: Date;
}

interface LogRow {
  id: number;
  workspaceId: number | null;
  taskId?: number | null;
  metadata: string | null;
  createdAt: Date;
}

/** The part of the database a proposal needs. */
export interface ProposalDb {
  activityLog: {
    findMany(args: unknown): Promise<LogRow[]>;
    findFirst(args: unknown): Promise<LogRow | null>;
    create(args: unknown): Promise<{ id: number }>;
    update(args: unknown): Promise<unknown>;
  };
}

function toProposal(row: LogRow): DesignRuleProposal {
  const data = readQuestionMetadata(row.metadata) as unknown as ProposalData;
  return {
    ...data,
    evidence: Array.isArray(data.evidence) ? data.evidence : [],
    id: row.id,
    workspaceId: row.workspaceId,
    createdAt: row.createdAt,
  };
}

/**
 * Every proposal, newest first, whatever its status.
 *
 * @param db - Database / データベース
 * @returns The proposals / 提案の一覧
 */
export async function listProposals(db: ProposalDb): Promise<DesignRuleProposal[]> {
  const rows = await db.activityLog.findMany({
    where: { action: PROPOSAL_ACTION },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return rows.map(toProposal);
}

/**
 * One proposal.
 *
 * @param db - Database / データベース
 * @param id - ActivityLog id / 提案の id
 * @returns The proposal, or null / 提案。無ければ null
 */
export async function readProposal(db: ProposalDb, id: number): Promise<DesignRuleProposal | null> {
  const row = await db.activityLog.findFirst({ where: { id, action: PROPOSAL_ACTION } });
  return row ? toProposal(row) : null;
}

/**
 * The task an approval of this proposal filed.
 *
 * NOTE: Found by the record written with the task, never by the task's text: a
 * description can be quoted, copied or written by the model.
 *
 * @param db - Database / データベース
 * @param proposalId - Proposal id / 提案の id
 * @returns The task id, or null when none was filed / タスクの id。未起票なら null
 */
export async function findFiledTaskId(db: ProposalDb, proposalId: number): Promise<number | null> {
  const rows = await db.activityLog.findMany({ where: { action: FILED_TASK_ACTION } });
  const row = rows.find((r) => readQuestionMetadata(r.metadata).proposalId === proposalId);
  return row?.taskId ?? null;
}

/**
 * Record a new proposal. No `taskId`: deleting a task must not delete the record.
 *
 * @param db - Database / データベース
 * @param data - The proposal / 提案
 * @param workspaceId - Workspace of the evidence / 根拠のワークスペース
 * @returns The new id / 提案の id
 */
export async function createProposal(
  db: ProposalDb,
  data: ProposalData,
  workspaceId: number | null,
): Promise<number> {
  const row = await db.activityLog.create({
    data: {
      action: PROPOSAL_ACTION,
      metadata: JSON.stringify(data),
      ...(workspaceId === null ? {} : { workspaceId }),
    },
  });
  return row.id;
}

/**
 * Save the outcome of a review.
 *
 * @param db - Database / データベース
 * @param proposal - The proposal as read / 読んだ提案
 * @param change - The new status and filed task / 新しい状態
 */
export async function saveReview(
  db: ProposalDb,
  proposal: DesignRuleProposal,
  change: Pick<ProposalData, 'status' | 'filedTaskId'>,
): Promise<void> {
  const { id, workspaceId: _workspaceId, createdAt: _createdAt, ...data } = proposal;
  await db.activityLog.update({
    where: { id },
    data: { metadata: JSON.stringify({ ...data, ...change }) },
  });
}
