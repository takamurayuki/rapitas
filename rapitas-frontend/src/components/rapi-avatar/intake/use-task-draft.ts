'use client';
/**
 * useTaskDraft
 *
 * Holds the two halves of ラピ filing a task: asking the backend what it
 * understood, and — separately, only when the user says so — creating it.
 *
 * The separation is the point. `POST /assistant/task-draft` writes nothing;
 * `POST /tasks` is reached only through `file()`, and only once the user has
 * supplied whatever the draft could not work out. What is filed is the draft
 * as edited, never as proposed.
 *
 * Not responsible for drawing any of it.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';
import {
  isFileable,
  type DraftSource,
  type EditableDraft,
  type TaskDraft,
} from './task-draft-types';
import { reportProposalOutcome } from './proposal-outcome-request';

const logger = createLogger('rapi-intake');

/** Turn a draft into the form the user edits. */
function toEditable(draft: TaskDraft): EditableDraft {
  const s = draft.supervisor;
  return {
    title: draft.title,
    // The supervisor-grade description is the five sections the card shows;
    // the plain one is the utterance and the model's summary.
    description: s ? s.description : draft.description,
    priority: draft.priority ?? s?.priority.value,
    ...(s && s.dependsOn.length > 0 ? { dependsOn: s.dependsOn.map((d) => d.id) } : {}),
    dueDate: draft.dueDate,
    estimatedHours: draft.estimatedHours,
    themeId: draft.themeId,
    acceptanceCriteria: draft.acceptanceCriteria,
  };
}

/**
 * The criteria to file: the fixed ones of a supervisor-grade draft first —
 * they are not on the editable list, so they cannot be deleted there — then
 * the ones the person kept.
 *
 * @param edited - The draft as edited / 編集後の下書き
 * @param draft - The proposal / 提案
 * @returns The acceptanceCriteria field, or nothing / 送る完了条件
 */
export function criteriaToFile(
  edited: EditableDraft,
  draft: TaskDraft | null,
): { acceptanceCriteria?: string[] } {
  const fixed = draft?.supervisor?.fixedCriteria ?? [];
  const kept = (edited.acceptanceCriteria ?? []).filter((c) => !fixed.includes(c));
  const all = [...fixed, ...kept];
  return all.length ? { acceptanceCriteria: all.slice(0, 10) } : {};
}

export interface UseTaskDraft {
  /** What was proposed, kept so the UI can show the reasons beside each field. */
  draft: TaskDraft | null;
  /** Which reader produced it, so a weaker fallback draft can say so. */
  source: DraftSource | null;
  /** The same draft as the user now has it. */
  edited: EditableDraft | null;
  proposing: boolean;
  filing: boolean;
  error: boolean;
  /** Set once a task has been created, so the UI can link to it. */
  filedTaskId: number | null;
  /** The task was filed but its prerequisites were refused (task 1604). */
  dependencyError: string | null;
  fileable: boolean;
  propose: (text: string) => Promise<void>;
  edit: (patch: Partial<EditableDraft>) => void;
  file: () => Promise<void>;
  reset: () => void;
}

/**
 * Ask ラピ what it understood, then file it if the user approves.
 *
 * @returns The draft, what the user has changed, and the two actions / 下書き・編集内容・2つの操作
 */
export function useTaskDraft(): UseTaskDraft {
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [source, setSource] = useState<DraftSource | null>(null);
  const [edited, setEdited] = useState<EditableDraft | null>(null);
  const [proposing, setProposing] = useState(false);
  const [filing, setFiling] = useState(false);
  const [error, setError] = useState(false);
  const [filedTaskId, setFiledTaskId] = useState<number | null>(null);
  const [dependencyError, setDependencyError] = useState<string | null>(null);
  // A ref, not `filing`: two presses in one frame both still see filing=false,
  // and the second would file the same draft again (task 1604, verify R5).
  const filingNow = useRef(false);
  // The proposal still open on the card. Cleared once the task is filed, so
  // clearing the card after a successful create is never read as a decline.
  const openProposal = useRef<number | null>(null);
  // Set when the card is discarded while a create is in flight: if that create
  // then fails, the discard stands and is reported as a decline.
  const discardedWhileFiling = useRef(false);
  // The proposal the create in flight belongs to: a new draft can replace the
  // open one while that create is pending, and its result must not be booked
  // under the newer proposal.
  const filingProposal = useRef<number | null>(null);

  const reset = useCallback(() => {
    // Only a discard of a card still open counts as declining it; a card being
    // filed right now is about to be adopted.
    if (openProposal.current !== null) {
      if (filingNow.current && openProposal.current === filingProposal.current) {
        discardedWhileFiling.current = true;
      } else {
        void reportProposalOutcome(openProposal.current, 'declined');
        openProposal.current = null;
      }
    }
    setDraft(null);
    setSource(null);
    setEdited(null);
    setError(false);
    setFiledTaskId(null);
    setDependencyError(null);
  }, []);

  const propose = useCallback(async (text: string) => {
    if (!text.trim()) return;
    setProposing(true);
    setError(false);
    setFiledTaskId(null);
    try {
      const res = await fetch(`${API_BASE_URL}/assistant/task-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { draft: TaskDraft; source?: DraftSource };
      setDraft(data.draft);
      // A new draft replacing an open one is a retry, not a decline.
      openProposal.current = data.draft.proposalId ?? null;
      setSource(data.source ?? null);
      setEdited(toEditable(data.draft));
    } catch (err) {
      // Nothing was created, so there is nothing to undo — say so and stop.
      logger.warn({ err }, 'task draft failed');
      setDraft(null);
      openProposal.current = null;
      setSource(null);
      setEdited(null);
      setError(true);
    } finally {
      setProposing(false);
    }
  }, []);

  const edit = useCallback((patch: Partial<EditableDraft>) => {
    setEdited((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);

  const fileable = useMemo(() => (edited ? isFileable(edited) : false), [edited]);

  const file = useCallback(async () => {
    // Guarded here as well as in the UI: a draft missing its theme must not
    // become a task with a guessed one, whatever path reaches this.
    if (!edited || !isFileable(edited) || filingNow.current) return;
    filingNow.current = true;
    const proposalAtStart = openProposal.current;
    filingProposal.current = proposalAtStart;
    setFiling(true);
    setError(false);
    try {
      // Through ラピ's own surface rather than the general task API: that
      // route checks the act against the capability registry and refuses to
      // run without the confirmation this flag carries.
      const res = await fetch(`${API_BASE_URL}/assistant/task-create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirmed: true,
          task: {
            title: edited.title.trim(),
            themeId: edited.themeId,
            ...(edited.description ? { description: edited.description } : {}),
            ...(edited.priority ? { priority: edited.priority } : {}),
            ...(edited.dueDate ? { dueDate: edited.dueDate } : {}),
            ...(edited.estimatedHours ? { estimatedHours: edited.estimatedHours } : {}),
            ...criteriaToFile(edited, draft),
            ...(edited.dependsOn?.length ? { dependsOn: edited.dependsOn } : {}),
            // Tells the server to keep the fixed criteria whatever the card sent.
            ...(draft?.supervisor ? { draftKind: 'supervisor' } : {}),
          },
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const created = (await res.json()) as { id?: number; dependencyError?: string };
      if (proposalAtStart !== null && created.id) {
        void reportProposalOutcome(proposalAtStart, 'adopted', [created.id]);
        if (openProposal.current === proposalAtStart) openProposal.current = null;
      }
      setFiledTaskId(created.id ?? null);
      setDependencyError(created.dependencyError ?? null);
      setDraft(null);
      setEdited(null);
    } catch (err) {
      logger.warn({ err }, 'filing the draft failed');
      if (discardedWhileFiling.current && proposalAtStart !== null) {
        void reportProposalOutcome(proposalAtStart, 'declined');
        if (openProposal.current === proposalAtStart) openProposal.current = null;
      }
      setError(true);
    } finally {
      filingNow.current = false;
      discardedWhileFiling.current = false;
      filingProposal.current = null;
      setFiling(false);
    }
  }, [draft, edited]);

  return {
    draft,
    source,
    edited,
    proposing,
    filing,
    error,
    filedTaskId,
    dependencyError,
    fileable,
    propose,
    edit,
    file,
    reset,
  };
}
