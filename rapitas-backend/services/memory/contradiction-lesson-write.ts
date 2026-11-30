import { prisma } from '../../config/database';
import {
  activeLessonVersion,
  SUPERVISOR_LESSON_SOURCE,
  type LessonVersion,
} from './supervisor-lesson-version';

type ContradictionDb = Pick<typeof prisma, 'knowledgeEntry' | 'knowledgeContradiction'>;
type EntrySnapshot = LessonVersion & { id: number; sourceType: string };
const staleLesson = Symbol('stale supervisor lesson');

/** 両側の教訓の版をロックしてから、同じトランザクションで矛盾の変更を保存する。 */
export async function withCurrentLessonPair<T>(
  first: EntrySnapshot,
  second: EntrySnapshot,
  write: (db: ContradictionDb) => Promise<T>,
): Promise<T | undefined> {
  const lessons = [first, second]
    .filter((row) => row.sourceType === SUPERVISOR_LESSON_SOURCE)
    .sort((a, b) => a.id - b.id);
  if (lessons.length === 0) return write(prisma);
  try {
    return await prisma.$transaction(async (tx) => {
      for (const row of lessons) {
        const current = await tx.knowledgeEntry.findUnique({
          where: { id: row.id },
          select: { updatedAt: true },
        });
        if (!current) throw staleLesson;
        const result = await tx.knowledgeEntry.updateMany({
          where: { ...activeLessonVersion(row.id, row), updatedAt: current.updatedAt },
          data: { updatedAt: current.updatedAt },
        });
        if (result.count !== 1) throw staleLesson;
      }
      return write(tx);
    });
  } catch (error) {
    if (error === staleLesson) return undefined;
    throw error;
  }
}
