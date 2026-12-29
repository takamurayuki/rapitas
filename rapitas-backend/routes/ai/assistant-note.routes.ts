/**
 * Assistant Note Routes
 *
 * `POST /assistant/note/draft` shows a study note; `POST /assistant/note/commit`
 * saves it, and only with the user's confirmation.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  assertCapabilityAllowed,
  recordAction,
  ConfirmationRequiredError,
} from '../../services/assistant';
import {
  generateNoteProposal,
  resolveNotePlacement,
  NoteDiagramMissingError,
  MAX_CONVERSATION_TURNS,
  type NoteSearchStats,
} from '../../services/assistant/note/note-proposal';
import { pickNoteGoal } from '../../services/assistant/note/note-goal';
import {
  saveNote,
  NoteContentRejectedError,
  NoteWriteConflictError,
} from '../../services/notes/note-write';
import { NotePlacementError } from '../../services/notes/placement/placement-write';
import { scopeWhere } from '../../services/notes/note-scope';
import { MAX_NOTE_CONTENT, MAX_NOTE_TITLE } from '../../services/notes/note-limits';

const logger = createLogger('assistant-note');

const goalId = t.Optional(t.Integer({ minimum: 1 }));

/** The status and code a failed save answers with. */
function saveRefusal(err: unknown): { status: number; error: string } {
  if (err instanceof NoteContentRejectedError) {
    return {
      status: 400,
      error: err.reason === 'legacy_html' ? 'legacy_html_content' : 'note_too_long',
    };
  }
  if (err instanceof NoteWriteConflictError) return { status: 409, error: 'note_conflict' };
  if (err instanceof NotePlacementError) return { status: err.status, error: err.code };
  return { status: 500, error: 'note_save_failed' };
}

export const assistantNoteRoutes = new Elysia({ prefix: '/assistant' })
  .post(
    '/note/draft',
    async ({ body, set }) => {
      // Kept outside the try so a failed draft's audit row has the counts too.
      let stats: NoteSearchStats | undefined;
      try {
        const proposal = await generateNoteProposal(body.text, body.conversation, (latest) => {
          stats = latest;
        });
        // An open goal decides; without one the model picks from the pursued goals.
        const destination =
          body.goalId === undefined
            ? await pickNoteGoal(body.text, body.conversation, proposal.title)
            : { goalId: body.goalId, themeId: await resolveNotePlacement(body.goalId) };
        await recordAction({
          capabilityId: 'note.draft',
          status: 'proposed',
          args: { text: body.text, goalId: body.goalId },
          result: { title: proposal.title, length: proposal.content.length, ...stats },
        });
        return {
          success: true,
          draft: { draftId: crypto.randomUUID(), ...proposal, ...destination },
        };
      } catch (err) {
        const error =
          err instanceof NoteDiagramMissingError ? 'diagram_missing' : 'note_draft_failed';
        await recordAction({
          capabilityId: 'note.draft',
          status: 'failed',
          args: { text: body.text, goalId: body.goalId },
          result: stats,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        logger.warn({ err }, 'note draft failed');
        set.status = 502;
        return { success: false, error };
      }
    },
    {
      body: t.Object({
        text: t.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
        goalId,
        conversation: t.Optional(
          t.Array(
            t.Object({
              role: t.Union([t.Literal('user'), t.Literal('assistant')]),
              content: t.String({ maxLength: 8000 }),
            }),
            { maxItems: MAX_CONVERSATION_TURNS },
          ),
        ),
      }),
    },
  )
  .post(
    '/note/commit',
    async ({ body, set }) => {
      // The body itself stays out of the audit row: its title and size say what was asked.
      const args = { title: body.title, length: body.content.length, goalId: body.goalId };
      try {
        assertCapabilityAllowed('note.save', { confirmed: body.confirmed });
      } catch (err) {
        if (!(err instanceof ConfirmationRequiredError)) throw err;
        await recordAction({
          capabilityId: 'note.save',
          status: 'refused',
          args,
          errorMessage: err.message,
        });
        set.status = 400;
        return { success: false, error: 'confirmation_required' };
      }

      // A fixed id per draft: a second press finds the note instead of making
      // another, and never overwrites what was edited since.
      const noteId = `rapi-note-${body.draftId.toLowerCase()}`;
      try {
        const existing = await prisma.note.findFirst({
          where: { id: noteId, ...scopeWhere() },
          select: { id: true },
        });
        if (existing) return { success: true, noteId, alreadySaved: true };

        const themeId = await resolveNotePlacement(body.goalId);
        await saveNote(prisma, noteId, {
          title: body.title,
          content: body.content,
          source: 'chat',
          placement: themeId === null ? { kind: 'none' } : { kind: 'theme', id: themeId },
        });
        await recordAction({
          capabilityId: 'note.save',
          status: 'executed',
          args,
          result: { noteId, themeId },
        });
        return { success: true, noteId, alreadySaved: false };
      } catch (err) {
        const refusal = saveRefusal(err);
        await recordAction({
          capabilityId: 'note.save',
          status: 'failed',
          args,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        logger.warn({ err, noteId }, 'note save failed');
        set.status = refusal.status;
        return { success: false, error: refusal.error };
      }
    },
    {
      body: t.Object({
        confirmed: t.Boolean(),
        draftId: t.String({
          pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
        }),
        title: t.String({ minLength: 1, maxLength: MAX_NOTE_TITLE }),
        content: t.String({ minLength: 1, maxLength: MAX_NOTE_CONTENT }),
        goalId,
      }),
    },
  );

export default assistantNoteRoutes;
