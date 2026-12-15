/**
 * Notes Organize Routes
 *
 * The automatic folder organizer over HTTP (nav78 §3.4 手動, §3.5 結果の返し方):
 *
 * - `POST /notes/organize` — run it now for the request's workspace. 409
 *   `organize_running` while a run of that workspace is in progress in this
 *   process; 500 `organize_failed` (with the run id) when the plan could not
 *   be made. Otherwise the result: moved notes, created folders, the
 *   skip / failure / carry-over counts and the run record's errorSummary
 *   (`aborted_after_consecutive_failures` first when the writes stopped after
 *   consecutive failures; the screens word that stop apart from others).
 * - `GET /notes/organize/runs` — the workspace's latest run (or null, with
 *   the same errorSummary), for 「前回の自動整理」 on the notes screen.
 *
 * Not responsible for the scheduled trigger (stage 3).
 */
import { Elysia } from 'elysia';
import { prisma } from '../../../config/database';
import { requestWorkspaceId } from '../../../services/notes/note-scope';
import {
  OrganizePlanError,
  OrganizeRunningError,
  latestRun,
  organizeNotesNow,
} from '../../../services/notes/organize';

export const notesOrganizeRoutes = new Elysia({ prefix: '/notes/organize' })
  .post('/', async ({ set }) => {
    try {
      return { success: true, ...(await organizeNotesNow(prisma)) };
    } catch (error) {
      if (error instanceof OrganizeRunningError) {
        set.status = 409;
        return { success: false, error: error.code };
      }
      if (error instanceof OrganizePlanError) {
        set.status = 500;
        return { success: false, error: 'organize_failed', runId: error.runId };
      }
      throw error;
    }
  })

  .get('/runs', async () => ({
    success: true,
    run: await latestRun(prisma, requestWorkspaceId()),
  }));

export default notesOrganizeRoutes;
