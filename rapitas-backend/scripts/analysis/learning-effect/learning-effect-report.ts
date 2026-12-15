/**
 * learning-effect report
 *
 * Read-only report of rejections per kind and week, and of how they changed
 * around each learning. Prints Markdown only after every read succeeded;
 * writes nothing to the backend or the database.
 *
 * Usage (from rapitas-backend):
 *   bun run scripts/analysis/learning-effect/learning-effect-report.ts \
 *     --as-of 2026-12-05T00:00:00Z [--base-url http://127.0.0.1:3001]
 */
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { compareBeforeAfter } from '../../../services/self-improvement/learning-effect/before-after';
import {
  LESSON_KINDS,
  SUPERVISOR_LESSON_KINDS,
  buildCatalog,
  supervisorLessonKind,
  type LessonHeading,
} from '../../../services/self-improvement/learning-effect/lesson-catalog';
import type { RejectionKind } from '../../../services/self-improvement/learning-effect/rejection-kind';
import {
  buildWeekly,
  collectRejections,
} from '../../../services/self-improvement/learning-effect/rejection-weekly';
import { fetchSnapshot, timedFetch, type FetchLike, type KnowledgeRow } from './fetch';
import { renderReport } from './render';

const REPO_ROOT = join(import.meta.dir, '../../../..');
const LESSON_DIR = 'docs/lessons';
const DONE = ['done', 'completed'];

export interface ReportDeps {
  fetchFn: FetchLike;
  readLessons: () => Array<{ file: string; markdown: string }>;
  lessonDate: (heading: LessonHeading) => Promise<Date | null>;
  lessonKinds: Record<string, RejectionKind>;
}

const defaultDeps: ReportDeps = {
  fetchFn: timedFetch,
  readLessons: () =>
    readdirSync(join(REPO_ROOT, LESSON_DIR))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .sort()
      .map((file) => ({
        file,
        markdown: readFileSync(join(REPO_ROOT, LESSON_DIR, file), 'utf8'),
      })),
  // The commit that first added the heading line; dates in the text are the
  // incident's, not the day the lesson arrived.
  lessonDate: async ({ file, line }) => {
    const { stdout } = await promisify(execFile)(
      'git',
      ['log', '--reverse', '--format=%cI', `-S${line}`, '--', `${LESSON_DIR}/${file}`],
      { cwd: REPO_ROOT },
    );
    const first = stdout.split('\n')[0]?.trim();
    return first ? new Date(first) : null;
  },
  lessonKinds: LESSON_KINDS,
};

function parseArgs(argv: string[]) {
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const raw = value('--as-of');
  const asOf = new Date(raw ?? '');
  if (!raw || !/^\d{4}-\d{2}-\d{2}T/.test(raw) || Number.isNaN(asOf.getTime())) {
    throw new Error('--as-of <ISO 8601 の日時> が必要です');
  }
  return { asOf, baseUrl: value('--base-url') ?? 'http://127.0.0.1:3001' };
}

async function buildReport(argv: string[], deps: ReportDeps): Promise<string> {
  const { asOf, baseUrl } = parseArgs(argv);
  const snapshot = await fetchSnapshot(baseUrl, asOf, deps.fetchFn);
  const collected = collectRejections(snapshot.transitions, asOf);
  const completions = snapshot.tasks
    .filter((t) => DONE.includes(t.status) && t.completedAt)
    .map((t) => new Date(t.completedAt!))
    .filter((d) => d < asOf);
  const compare = (kind: RejectionKind | null, at: Date | null) =>
    compareBeforeAfter({
      kind,
      at,
      asOf,
      firstRecordAt: collected.firstRecordAt,
      rejections: collected.kept,
      completions,
    });

  const catalog = buildCatalog(deps.readLessons(), deps.lessonKinds);
  const lessons = [];
  for (const heading of catalog.lessons) {
    // NOTE: A lesson added after the as-of time stays listed (as 期間不足) —
    // every lesson heading must appear in the table.
    const found = await deps.lessonDate(heading);
    lessons.push({
      name: `${heading.title} (${heading.file})`,
      date: found,
      kind: heading.kind,
      comparison: compare(heading.kind, found),
    });
  }

  const knowledgeRow = (entry: KnowledgeRow) => {
    const kind =
      entry.sourceType === 'supervisor_lesson' ? supervisorLessonKind(entry.sourceId) : null;
    const date = new Date(entry.createdAt);
    const ref = entry.sourceRef ? ` / ${entry.sourceRef}` : '';
    return {
      name: `#${entry.id} ${entry.sourceId ?? entry.sourceType}${ref}`,
      date,
      kind,
      comparison: compare(kind, date),
      archived: entry.forgettingStage === 'archived',
    };
  };
  const registered = new Set(snapshot.supervisorLessons.map((e) => e.sourceId));

  return renderReport({
    asOf,
    firstRecordAt: collected.firstRecordAt,
    weekly: buildWeekly(collected, asOf),
    lessons,
    excluded: catalog.excluded,
    knowledge: [...snapshot.supervisorLessons, ...snapshot.playbooks].map(knowledgeRow),
    missingSupervisorSlugs: Object.keys(SUPERVISOR_LESSON_KINDS).filter(
      (slug) => !registered.has(`supervisor_lesson:${slug}`),
    ),
    supervisorCount: snapshot.supervisorLessons.length,
    playbookCount: snapshot.playbooks.length,
    otherKnowledgeCount: snapshot.otherKnowledgeCount,
  });
}

/**
 * Run the report without touching process state.
 *
 * @param argv - Arguments after the script name / 引数
 * @param overrides - Replaced dependencies for tests / テスト用の差し替え
 * @returns Exit code and the two streams; stdout is empty on any failure / 終了コードと出力
 */
export async function run(argv: string[], overrides: Partial<ReportDeps> = {}) {
  try {
    const stdout = await buildReport(argv, { ...defaultDeps, ...overrides });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: 1, stdout: '', stderr: `learning-effect report failed: ${message}\n` };
  }
}

if (import.meta.main) {
  const result = await run(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
