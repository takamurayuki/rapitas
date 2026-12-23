/**
 * RapiModes
 *
 * The kinds of request ラピ can route a sentence to, and the glyph each is
 * shown with in the conversation's routing note.
 *
 * There used to be a tab per mode and a fallback for which tabs existed
 * where. Every mode is reached by writing to her now (2026-11-14), so what
 * is left is the list and the glyphs.
 */
import {
  Combine,
  Eraser,
  ListFilter,
  Joystick,
  ListPlus,
  Locate,
  MessageSquareReply,
  NotebookPen,
  OctagonAlert,
  Pencil,
  Signpost,
  SquareArrowOutUpRight,
  Telescope,
  type LucideIcon,
} from 'lucide-react';
import type { PromptDestination } from './RapiPrompt';

/** A mode a sentence can be routed to. */
export type PanelMode = PromptDestination;

/**
 * One glyph per mode, beside the note that says where a sentence went.
 *
 * `ListPlus` is the app's established 起票 glyph, `OctagonAlert` its 対応待ち
 * one and `Pencil` its edit one, reused here for the same meanings. The
 * others are recorded in `.claude/icon-policy/`.
 */
export const MODE_ICONS: Record<PanelMode, LucideIcon> = {
  watch: OctagonAlert,
  create: ListPlus,
  ask: ListFilter,
  consult: Locate,
  tidy: Eraser,
  roadmap: Signpost,
  change: Pencil,
  // Tidying the idea box (2026-11-17): merging near-duplicates is its main
  // act, and each mode keeps a glyph of its own (rapi-modes.test.ts).
  ideaTidy: Combine,
  // Task 1604: the supervisor's status answer, a reply to a waiting
  // question, and an operation on a task. Each new here; recorded in
  // .claude/icon-policy/.
  status: Telescope,
  reply: MessageSquareReply,
  operate: Joystick,
  // Task 2255: writing a note up, the app's established note glyph.
  note: NotebookPen,
  // Task 2272: opening a screen in the main window.
  open: SquareArrowOutUpRight,
};
