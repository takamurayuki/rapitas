/**
 * SuperviseCapabilities
 *
 * ラピ's declared supervision operations: reading what needs a hand, routing,
 * status answers, reply and operation proposals, companions and auto-run.
 * Aggregated by capabilities.ts, which every caller imports.
 */
import type { AssistantCapability } from './capabilities';

/** See capabilities.ts for what each field means. */
export const SUPERVISE_CAPABILITIES = [
  {
    // The first step of giving ラピ a supervisor's job, and deliberately the
    // only one for now: reading. Her judgement about what needs a hand is
    // unproven, and read-only is the only way to find out whether it is any
    // good — if she flags twenty and two get acted on, the conditions are
    // wrong, not the permissions. Acting on what she finds would also have
    // to settle who wins when the existing watchers disagree with her, which
    // is a decision this entry does not need to make.
    id: 'task.supervise',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Picks which of her destinations a sentence means. Safe to let a model
    // decide precisely because every destination is itself a read: the two
    // that can change anything ask for confirmation after you arrive. So a
    // wrong turn costs a wasted read, and the router is allowed to refuse —
    // the tabs still work.
    id: 'assistant.route',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Arms auto-run for a theme. Undone by stopping it — which cannot take
    // back work an agent already did while it ran, which is why this asks.
    id: 'autorun.start',
    writes: true,
    requiresConfirmation: true,
    undo: 'stop-what-was-started',
  },
  {
    // Reads a consultation sentence and the task's companion row, and
    // proposes starting or stopping — the card the user confirms. Writes
    // nothing, so it needs no confirmation of its own.
    id: 'companion.draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // "伴走して" on a task ラピ did not create (companion design 4.3, Q1).
    // Writes one TaskCompanion row and asks first, because it changes what
    // she will keep reporting on. Undone by companion.stop below.
    id: 'companion.start',
    writes: true,
    requiresConfirmation: true,
    undo: 'stop-what-was-started',
  },
  {
    // Closes the row (closedAt), never deletes it: when and why she stopped
    // watching is part of the task's history.
    id: 'companion.stop',
    writes: true,
    requiresConfirmation: true,
    undo: 'restore-previous-values',
  },
  {
    // What changed on accompanied tasks since the user last looked, and what
    // waits on them (stage 2, design 段D). Counts only — no model. The one
    // thing it moves is the display cursor TaskCompanion.lastDigestTransitionId,
    // which is rebuildable from WorkflowTransition and not state (design 4.3),
    // so it is declared as a read. It only LINKS to the decision screen: plan
    // approval, answering, review holds, halt release and plan revision are not
    // ラピ's to perform and are deliberately absent from this registry
    // (design 2章; capabilities.decisions.test.ts).
    id: 'companion.digest',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },

  {
    // Answers "いま何が動いている？", "<id> はなぜ止まっている？", "回答待ちの質問は？",
    // the bounce rate and CI, from the database and the cycle log. No model.
    // Changes no user data; a numbered question adds its inquiry record
    // (services/assistant/status/status-inquiry.ts).
    id: 'task.status',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Reads "<id> の質問に A で答えて" into the card a person confirms. It sends
    // nothing: replying is a person's decision, and the screen sends it
    // through the human route (design 2章; capabilities.decisions.test.ts).
    id: 'question.reply-draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Reads "1600 を止めて", "枠を空けて", "依存させて" into a card listing what
    // is there, what changes and what is lost. Changes nothing; the screen
    // performs the person's act after they confirm.
    id: 'task.operate-draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
] as const satisfies readonly AssistantCapability[];
