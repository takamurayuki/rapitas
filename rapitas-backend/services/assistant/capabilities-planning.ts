/**
 * PlanningCapabilities
 *
 * ラピ's declared operations for planning: research, roadmaps, the profile
 * interview the roadmaps are planned against, and study notes.
 * Aggregated by capabilities.ts, which every caller imports.
 */
import type { AssistantCapability } from './capabilities';

/** See capabilities.ts for what each field means. */
export const PLANNING_CAPABILITIES = [
  {
    // The one capability that reaches the network. It writes nothing and
    // needs no confirmation for the same reason the drafting half does not
    // — it only looks things up — but it is the only place where what comes
    // back is about the world rather than about this backlog, so every
    // candidate carries the URL it came from and an unfound value stays
    // empty. See services/assistant/research.ts.
    id: 'research.candidates',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Turns "I want to do X" into a plan: where it belongs, what it breaks
    // into, and what she still needs told. Writes nothing, which is what
    // lets a model shape the whole thing — every part is read before the
    // commit below creates any of it.
    id: 'roadmap.draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Creates the theme, project and tasks the user approved. No model runs
    // in this half: what is created is exactly what was on screen. Undoing
    // means removing what was made — the tasks go to the trash, but a theme
    // or project created here does not, which is why the plan shows what it
    // intends to create before this runs.
    id: 'roadmap.commit',
    writes: true,
    requiresConfirmation: true,
    undo: 'delete-what-was-made',
  },
  {
    // One pass of the preference scan; the row is also what marks the
    // materials already judged (services/assistant/preferences).
    id: 'preference.scan',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // The one-time suggestion to take the interview below. The row is also what
    // keeps it from being suggested again (profile-invite.ts).
    id: 'profile.invite',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Asks the user who they are, with choices, a round at a time. Reads
    // nothing and writes nothing — the answers live on the screen until the
    // write-up below is applied to the settings card and saved by hand.
    id: 'profile.interview',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Writes the answers up as the introduction every roadmap is planned
    // against. Separate from the asking so the audit log can tell a round of
    // questions from the text it produced. Still writes nothing: the draft
    // is shown, and replacing or appending is the user's own act.
    id: 'profile.draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Writes an explanation up as a note draft, checking the pages it cites.
    // Nothing is stored until note.save.
    id: 'note.draft',
    writes: false,
    requiresConfirmation: false,
    undo: 'nothing-to-undo',
  },
  {
    // Saves the draft the user confirmed as one new note.
    id: 'note.save',
    writes: true,
    requiresConfirmation: true,
    undo: 'delete-what-was-made',
  },
] as const satisfies readonly AssistantCapability[];
