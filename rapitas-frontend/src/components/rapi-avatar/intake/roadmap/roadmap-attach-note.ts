/**
 * roadmap-attach-note
 *
 * Points every created task at the roadmap note. Split out of use-roadmap so
 * the hook stays under the file-size limit; writing the note is not done here.
 */
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';
import type { Committed, Draft } from './roadmap.types';

const logger = createLogger('rapi-roadmap');

/**
 * Hang the note off every task, both ways.
 *
 * The note lists the tasks, but from inside a task the note was invisible:
 * nothing in the description pointed back at the reasoning. The chip shape
 * is the app's own — `NoteLinksSection` offers it for pasting — and it
 * opens the task's split view with the note beside it.
 *
 * Best-effort on purpose. The tasks and the note already exist by now, so
 * a failed description update is a missing shortcut, not a failed roadmap;
 * reporting it as one would send the user looking for something to redo.
 *
 * @param noteId - The note just written / 書いたノートのID
 * @param plan - The approved plan, for each step's own text / 承認された計画
 * @param made - What was created / 作成結果
 */
export async function attachNote(noteId: string, plan: Draft, made: Committed): Promise<void> {
  for (const [index, taskId] of made.taskIds.entries()) {
    // NOTE: The stored text wins: the server may have added the study materials,
    // and rewriting from the drafted step would delete them.
    const description = made.descriptions?.[index] ?? plan.steps[index]?.description;
    const reference = `参考: [${plan.goal}](/rapitas-note/${taskId}/${noteId})`;
    try {
      const res = await fetch(`${API_BASE_URL}/tasks/${taskId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: [description, reference].filter(Boolean).join('\n\n'),
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      logger.warn({ err, taskId }, 'could not point the task at the note');
    }
  }
}
