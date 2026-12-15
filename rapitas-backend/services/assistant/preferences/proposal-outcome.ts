/**
 * proposal-outcome
 *
 * Pure summaries and comparisons of what ラピ proposed on a draft card and what
 * the user then sent: adopted as is, adopted after editing, or declined.
 * Not responsible for storage; the route reads and writes the audit rows.
 */
import { criteriaFromDescription, normalizeCriteria } from '../criteria-proposal';

/** What the task card showed; stored under `result.proposal` of a `task.draft` row. */
export interface TaskProposal {
  title: string;
  description: string;
  /** The supervisor-grade description, shown by the web card instead of `description`. */
  supervisorDescription?: string;
  acceptanceCriteria: string[];
  /** Criteria the server and clients add by themselves; never an edit. */
  fixedCriteria: string[];
}

/** One step of a roadmap card. */
export interface RoadmapStepProposal {
  title: string;
  criteria: string[];
}

/** What the roadmap card showed; stored under `result.proposal` of a `roadmap.draft` row. */
export interface RoadmapProposal {
  steps: RoadmapStepProposal[];
}

/** How a proposal ended. */
export type ProposalOutcomeKind = 'adopted_as_is' | 'adopted_edited' | 'declined';

/** Comparison result; `changed` lists what the user edited. */
export interface ProposalComparison {
  outcome: 'adopted_as_is' | 'adopted_edited';
  changed: string[];
}

/** The most criteria a create request carries (the web card's own cap). */
const MAX_FILED_CRITERIA = 10;
const trimmed = (text: string | undefined) => (text ?? '').trim();
const sameSet = (a: string[], b: string[]) => {
  const left = new Set(a.map(trimmed));
  const right = new Set(b.map(trimmed));
  return left.size === right.size && [...left].every((x) => right.has(x));
};

/**
 * Summarize a task draft as the card showed it.
 *
 * @param draft - The draft the route answered with / 画面に出す下書き
 * @param supervisor - The supervisor-grade sections, when built / 監督向けの下書き
 * @returns The proposal to store / 保存する提案
 */
export function summarizeTaskProposal(
  draft: { title: string; description?: string; acceptanceCriteria: string[] },
  supervisor?: { description: string; fixedCriteria: string[] } | null,
): TaskProposal {
  return {
    title: draft.title,
    description: draft.description ?? '',
    ...(supervisor ? { supervisorDescription: supervisor.description } : {}),
    acceptanceCriteria: draft.acceptanceCriteria,
    fixedCriteria: supervisor?.fixedCriteria ?? [],
  };
}

/**
 * Summarize roadmap steps with the same criteria rule the commit route applies.
 *
 * @param steps - Steps as drafted or as sent / 手順
 * @returns Title and criteria per step / 手順ごとの要約
 */
export function summarizeRoadmapSteps(
  steps: {
    title: string;
    description: string;
    acceptanceCriteria?: string[];
    userAcceptanceChecks?: string[];
  }[],
): RoadmapStepProposal[] {
  return steps.map((step) => {
    const sent = normalizeCriteria([
      ...(step.acceptanceCriteria ?? []),
      ...(step.userAcceptanceChecks ?? []),
    ]);
    return {
      title: step.title,
      criteria: sent.length ? sent : criteriaFromDescription(step.description),
    };
  });
}

/**
 * Compare the task the user created with what was proposed.
 *
 * @param proposal - What the card showed / 画面に出した提案
 * @param sent - The create request's task / 作成要求の task
 * @returns adopted_as_is when nothing but automatic additions differs / 差分の判定
 */
export function compareTaskProposal(
  proposal: TaskProposal,
  sent: {
    title: string;
    description?: string;
    acceptanceCriteria?: string[];
    userAcceptanceChecks?: string[];
  },
): ProposalComparison {
  const changed: string[] = [];
  if (trimmed(sent.title) !== trimmed(proposal.title)) changed.push('title');
  const description = trimmed(sent.description);
  // The web card shows the supervisor version and mobile the plain one.
  // Only versions the card really had: an absent supervisor version must not
  // make an emptied description look unchanged.
  const shown = [proposal.description, proposal.supervisorDescription]
    .filter((d): d is string => d !== undefined)
    .map(trimmed);
  if (!shown.includes(description)) changed.push('description');
  const fixed = new Set(proposal.fixedCriteria.map(trimmed));
  const without = (list: string[]) => list.filter((c) => !fixed.has(trimmed(c)));
  const sentCriteria = normalizeCriteria([
    ...(sent.acceptanceCriteria ?? []),
    ...(sent.userAcceptanceChecks ?? []),
  ]);
  const shownCriteria = without(proposal.acceptanceCriteria);
  // NOTE: the clients file at most MAX_FILED_CRITERIA with the fixed ones first,
  // so an unedited long list arrives cut short; that cut is not an edit.
  const room = Math.max(0, MAX_FILED_CRITERIA - proposal.fixedCriteria.length);
  const sentWithout = without(sentCriteria);
  if (!sameSet(sentWithout, shownCriteria) && !sameSet(sentWithout, shownCriteria.slice(0, room))) {
    changed.push('criteria');
  }
  return { outcome: changed.length ? 'adopted_edited' : 'adopted_as_is', changed };
}

/**
 * Compare the roadmap steps the user committed with what was proposed.
 *
 * @param proposal - What the card showed / 画面に出した提案
 * @param sent - Steps in the commit request, summarized / 送られた手順の要約
 * @returns The comparison / 差分の判定
 */
export function compareRoadmapProposal(
  proposal: RoadmapProposal,
  sent: RoadmapStepProposal[],
): ProposalComparison {
  const changed: string[] = [];
  if (sent.length !== proposal.steps.length) changed.push('stepCount');
  proposal.steps.forEach((step, i) => {
    const other = sent[i];
    if (!other) return;
    if (trimmed(other.title) !== trimmed(step.title)) changed.push(`step${i}.title`);
    if (!sameSet(other.criteria, step.criteria)) changed.push(`step${i}.criteria`);
  });
  return { outcome: changed.length ? 'adopted_edited' : 'adopted_as_is', changed };
}
