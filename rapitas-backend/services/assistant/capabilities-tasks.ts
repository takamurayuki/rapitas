/**
 * TaskCapabilities
 *
 * ラピ's declared operations on tasks themselves: drafting, filing, querying,
 * deleting, updating and their completion criteria.
 * Aggregated by capabilities.ts, which every caller imports.
 */
import type { AssistantCapability } from './capabilities';

/** See capabilities.ts for what each field means. */
export const TASK_CAPABILITIES = [
  {
    id: 'task.draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // How a draft card ended (adopted as is, edited, declined), told by the
    // client and judged against the stored proposal. Writes only its own row.
    id: 'proposal.outcome',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    id: 'task.create',
    writes: true,
    requiresConfirmation: true,
    undo: 'delete-what-was-made',
  },
  {
    // Answers questions about the backlog. The model turns the question into
    // a query and never into an answer, so every number comes from the
    // database — ラピ can be asked the wrong thing, but not be confidently
    // wrong about how many there are.
    id: 'task.query',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Lists what a set of conditions matches. The model-driven proposal can
    // only weigh a window of sixty; on a theme with 719 tasks that is not a
    // worse answer than a filter, it is the wrong instrument. Reads only.
    id: 'task.delete-filter',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Reads tasks and suggests which to remove. It writes nothing, so it
    // needs no confirmation — but what it suggests feeds a capability that
    // does, which is the whole reason the two are separate entries.
    id: 'task.delete-draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Only declarable because the trash exists. Before it, a deletion
    // cascaded across 43 relations with nothing kept, and this entry would
    // have had to say 'not-yet-possible' — which the roadmap (#1119) treats
    // as a reason not to ship the capability at all.
    id: 'task.delete',
    writes: true,
    requiresConfirmation: true,
    undo: 'restore-from-trash',
  },
  {
    // Stage 6 (#1119): reads a sentence as "this task, these changes". Writes
    // nothing — the proposal is a card the user confirms or ignores.
    id: 'task.update-draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Changes status, priority, theme or due date — and nothing else. The
    // audit row keeps every changed field's before and after, which is what
    // makes the undo possible; the undo restores only fields nobody has
    // touched since, so it can never overwrite a later edit.
    id: 'task.update',
    writes: true,
    requiresConfirmation: true,
    undo: 'restore-previous-values',
  },
  {
    // Stage 2 (companion design 段E): a proposed change to an existing task's
    // completion criteria — what is added, removed and reworded, why, and the
    // criteria revision it was built on. Writes nothing; the card it returns
    // is what the user confirms.
    id: 'task.criteria-draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Rewrites goals / constraints / acceptance criteria through
    // writeTaskCriteria, only against the revision the card was built on and
    // never while the jury judges, a verdict is pending or held, or after
    // done (design 4.5). The audit row keeps before/after and both revisions;
    // the undo restores the old criteria only if nothing changed since.
    id: 'task.criteria-update',
    writes: true,
    requiresConfirmation: true,
    undo: 'restore-previous-values',
  },
  {
    // Re-reads completion criteria the user edited on a confirmation card:
    // who checks each (jury / person), vague wording, the score. Writes
    // nothing; the create / commit that follows is what is confirmed.
    id: 'criteria.review',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
] as const satisfies readonly AssistantCapability[];
