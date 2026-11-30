/**
 * supervisor-lessons
 *
 * Imports the external supervisor's operating lessons into KnowledgeEntry with
 * their origin (`sourceType: 'supervisor_lesson'`) and date (`sourceRef:
 * 監督の教訓 YYYY-MM-DD`), pins them for 30 days and queues validation and
 * contradiction detection (operator decision D1-4). Lessons reach every recall
 * path (D1-3); only nightly consolidation skips them. Revocation marks the row
 * `rejected`, which every recall path already excludes.
 * NOT responsible for HTTP (supervisor-lessons-routes.ts) or the CLI.
 */
import { maskStringValue } from '../observability/decision-trace/mask';
import { createContentHash } from './utils';
import {
  activeLessonVersion,
  SUPERVISOR_LESSON_SOURCE,
  type LessonVersion,
} from './supervisor-lesson-version';

export { SUPERVISOR_LESSON_SOURCE };
/** Days a lesson is exempt from forgetting after each import. */
export const SUPERVISOR_LESSON_PIN_DAYS = 30;
const BASE_TAG = 'supervisor_lesson';
/** Present until the embed / validate / contradiction jobs are queued. */
const PENDING_QUEUE_TAG = 'supervisor_lesson:pending_queue';
const MAX_TITLE = 200;
const MAX_CONTENT = 4000;

/** One lesson as written by the supervisor. */
export interface SupervisorLessonInput {
  /** Stable id: `[a-z0-9-]+`. */
  slug: string;
  title: string;
  content: string;
  /** YYYY-MM-DD the lesson was written. */
  date: string;
}

type KbRow = Record<string, unknown> & { id: number };
type LessonStore = {
  knowledgeEntry: {
    findFirst(args: {
      where: Record<string, unknown>;
      orderBy?: { id: 'asc' };
    }): Promise<KbRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<KbRow>;
    update(args: { where: { id: number }; data: Record<string, unknown> }): Promise<KbRow>;
    updateMany(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<{ count: number }>;
  };
};

/** Injectable collaborators (prisma, memory queue, indexes, clock). */
export interface SupervisorLessonDeps {
  db: LessonStore & {
    $transaction<T>(
      fn: (db: LessonStore) => Promise<T>,
      options: { isolationLevel: 'Serializable' },
    ): Promise<T>;
  };
  queue: {
    enqueue(type: string, payload: Record<string, unknown>, priority: number): Promise<unknown>;
  };
  deleteEmbedding(id: number): void;
  invalidateLexicalIndex(): void;
  now?: () => Date;
}

async function defaultDeps(): Promise<SupervisorLessonDeps> {
  // Lazy: services/memory/index.ts pulls the whole memory system; importing
  // it here (never the reverse) keeps the module graph acyclic.
  const [{ prisma }, { memoryTaskQueue }, vectors, lexical] = await Promise.all([
    import('../../config/database'),
    import('./index'),
    import('./rag/vector-index'),
    import('./recall/lexical-index'),
  ]);
  return {
    db: prisma as unknown as SupervisorLessonDeps['db'],
    queue: memoryTaskQueue as unknown as SupervisorLessonDeps['queue'],
    deleteEmbedding: vectors.deleteEmbedding,
    invalidateLexicalIndex: lexical.invalidateLexicalIndex,
  };
}

const SLUG_RE = /^[a-z0-9-]{1,80}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// NOTE: the source is a personal memo; paths that name a user must not leak into the KB.
const USER_PATH_RES = [/[A-Za-z]:\\+Users\\+[^\\\s]+/i, /\/home\/[^/\s]+/, /\/Users\/[^/\s]+/];

/**
 * Validate one lesson (shape, length, date, secrets, user-named paths).
 *
 * @param raw - Candidate lesson. / 入力
 * @returns ok with the lesson, or the reasons. / 検証結果
 */
export function validateSupervisorLesson(
  raw: unknown,
): { ok: true; lesson: SupervisorLessonInput } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['lesson must be an object'] };
  const o = raw as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).trim() : '');
  const slug = str('slug');
  const title = str('title');
  const content = str('content');
  const date = str('date');
  const errors: string[] = [];
  if (!SLUG_RE.test(slug)) errors.push('slug must match [a-z0-9-]+ (max 80)');
  if (!title || title.length > MAX_TITLE) errors.push(`title must be 1-${MAX_TITLE} chars`);
  if (!content || content.length > MAX_CONTENT)
    errors.push(`content must be 1-${MAX_CONTENT} chars`);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (
    !DATE_RE.test(date) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
  ) {
    errors.push('date must be a real YYYY-MM-DD');
  }
  if (maskStringValue(`${title}\n${content}`).count > 0)
    errors.push('looks like it contains a secret');
  if (USER_PATH_RES.some((re) => re.test(`${title}\n${content}`))) {
    errors.push('contains an absolute path with a user name');
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, lesson: { slug, title, content, date } };
}

/** Per-lesson outcome. */
export interface LessonResult {
  slug: string;
  status: 'created' | 'updated' | 'unchanged' | 'requeued' | 'queue_failed';
  id: number;
}

const tagsOf = (row: KbRow): string[] => {
  try {
    const t = JSON.parse(String(row.tags ?? '[]'));
    return Array.isArray(t) ? t.map(String) : [];
  } catch {
    return [];
  }
};

/** Queue embed → validate → contradiction (same priorities as createKnowledgeEntry), then clear the marker. */
async function queueChecks(deps: SupervisorLessonDeps, row: KbRow): Promise<boolean> {
  const version = { entryVersion: row.entryVersion, contentHash: row.contentHash } as LessonVersion;
  const where = activeLessonVersion(row.id, version);
  const payload = { entryId: row.id, lessonVersion: version };
  try {
    if (!(await deps.db.knowledgeEntry.findFirst({ where }))) return true;
    await deps.queue.enqueue('embed', { ...payload, title: row.title, content: row.content }, 10);
    await deps.queue.enqueue('validate', payload, 5);
    await deps.queue.enqueue('detect_contradiction', payload, 3);
  } catch {
    return false; // the pending marker stays, so the next import re-queues
  }
  // NOTE: clear the marker only if the row is still the version that was just
  // queued. A newer import that raced in owns the marker of its own version.
  await deps.db.knowledgeEntry.updateMany({
    where,
    data: { tags: JSON.stringify([BASE_TAG]) },
  });
  return true;
}

/** 競合で中断された取込は、新しいトランザクションで同じ slug を読み直す。 */
async function lessonWrite<T>(
  db: SupervisorLessonDeps['db'],
  write: (store: LessonStore) => Promise<T>,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await db.$transaction(write, { isolationLevel: 'Serializable' });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (retry >= 2 || (code !== 'P2034' && code !== 'P1008' && code !== 'P2028')) throw error;
    }
  }
}

async function importOne(
  l: SupervisorLessonInput,
  deps: SupervisorLessonDeps,
): Promise<LessonResult> {
  const now = (deps.now ?? (() => new Date()))();
  const sourceId = `${SUPERVISOR_LESSON_SOURCE}:${l.slug}`;
  const sourceRef = `監督の教訓 ${l.date}`;
  const contentHash = createContentHash(l.content);
  const pinnedUntil = new Date(now.getTime() + SUPERVISOR_LESSON_PIN_DAYS * 86_400_000);
  const pending = JSON.stringify([BASE_TAG, PENDING_QUEUE_TAG]);
  const prepared = await lessonWrite(deps.db, async ({ knowledgeEntry }) => {
    const existing = await knowledgeEntry.findFirst({
      where: { sourceType: SUPERVISOR_LESSON_SOURCE, sourceId },
      orderBy: { id: 'asc' },
    });
    const same =
      existing &&
      existing.contentHash === contentHash &&
      existing.title === l.title &&
      existing.sourceRef === sourceRef &&
      existing.validationStatus !== 'rejected';
    if (existing && same)
      return {
        row: existing,
        status: tagsOf(existing).includes(PENDING_QUEUE_TAG) ? 'requeued' : 'unchanged',
      } as const;
    // NOTE: written directly, not via createKnowledgeEntry — that dedups onto a
    // similar existing row and would drop the origin and the date.
    const row = existing
      ? await knowledgeEntry.update({
          where: { id: existing.id },
          data: {
            title: l.title,
            content: l.content,
            contentHash,
            sourceRef,
            pinnedUntil,
            tags: pending,
            entryVersion: { increment: 1 },
            // NOTE: a changed text is not the text that was validated; back to pending.
            validationStatus: 'pending',
            validatedAt: null,
            validationMethod: null,
          },
        })
      : await knowledgeEntry.create({
          data: {
            sourceType: SUPERVISOR_LESSON_SOURCE,
            sourceId,
            title: l.title,
            content: l.content,
            contentHash,
            category: 'procedure',
            tags: pending,
            sourceRef,
            pinnedUntil,
          },
        });
    return { row, status: existing ? 'updated' : 'created' } as const;
  });
  const { row, status } = prepared;
  if (status === 'created' || status === 'updated') {
    if (status === 'updated') deps.deleteEmbedding(row.id);
    deps.invalidateLexicalIndex();
  }
  const ok = status === 'unchanged' || (await queueChecks(deps, row));
  return { slug: l.slug, status: ok ? status : 'queue_failed', id: row.id };
}

/**
 * Import lessons. Every lesson is validated first; if any is invalid nothing is written.
 *
 * @param lessons - Lessons to import. / 教訓
 * @param deps - Collaborators (defaults to the live system). / 依存
 * @returns Per-lesson results, or validation errors. / 結果
 */
export async function importSupervisorLessons(
  lessons: unknown[],
  deps?: SupervisorLessonDeps,
): Promise<{
  ok: boolean;
  results: LessonResult[];
  errors: Array<{ index: number; errors: string[] }>;
}> {
  const checked = lessons.map((l) => validateSupervisorLesson(l));
  const errors = checked.flatMap((c, index) => (c.ok ? [] : [{ index, errors: c.errors }]));
  if (errors.length > 0 || lessons.length === 0) {
    return {
      ok: false,
      results: [],
      errors: lessons.length === 0 ? [{ index: -1, errors: ['no lessons'] }] : errors,
    };
  }
  const d = deps ?? (await defaultDeps());
  const results: LessonResult[] = [];
  for (const c of checked) if (c.ok) results.push(await importOne(c.lesson, d));
  return { ok: true, results, errors: [] };
}

/**
 * Revoke a lesson: rejected (excluded by every recall path), unpinned, embedding removed.
 *
 * @param slug - Lesson slug. / 教訓の slug
 * @param deps - Collaborators. / 依存
 * @returns Whether a lesson was revoked. / 取り消したか
 */
export async function revokeSupervisorLesson(
  slug: string,
  deps?: SupervisorLessonDeps,
): Promise<{ revoked: boolean; id?: number }> {
  const d = deps ?? (await defaultDeps());
  const row = await d.db.knowledgeEntry.findFirst({
    where: {
      sourceType: SUPERVISOR_LESSON_SOURCE,
      sourceId: `${SUPERVISOR_LESSON_SOURCE}:${slug}`,
    },
  });
  if (!row) return { revoked: false };
  await d.db.knowledgeEntry.update({
    where: { id: row.id },
    data: { validationStatus: 'rejected', pinnedUntil: null },
  });
  d.deleteEmbedding(row.id);
  d.invalidateLexicalIndex();
  return { revoked: true, id: row.id };
}
