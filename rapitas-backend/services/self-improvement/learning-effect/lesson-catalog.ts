/**
 * learning-effect/lesson-catalog
 *
 * Lists the lesson headings of docs/lessons and holds the fixed tables that map
 * a lesson to the rejection kind it addresses. Headings are read at run time so
 * a new lesson shows up (as unmapped) instead of being silently missed.
 */
import type { RejectionKind } from './rejection-kind';

export interface LessonHeading {
  file: string;
  title: string;
  /** The heading line as written; used to date it in git history. */
  line: string;
}

/** `file::title` of headings whose lesson addresses one kind of rejection. */
export const LESSON_KINDS: Record<string, RejectionKind> = {
  'task-criteria-writing.md::Define success by what was confirmed, not by what did not fail':
    'implementation_gap',
  "task-criteria-writing.md::A question's answer does not change the criteria":
    'requirement_replan',
  'task-criteria-writing.md::Verify against the head that CI checked': 'ci_failure',
  'gates-that-do-not-measure.md::4. `mock.module` omitting an export stops the whole file':
    'ci_failure',
  'gates-that-do-not-measure.md::9. A red job whose workflow concludes success': 'ci_failure',
  'measurement-discipline.md::Honest reporting of what was not verified': 'verify_contradiction',
  'measurement-discipline.md::Separate what was measured from what was inferred':
    'verify_contradiction',
};

/** Headings that state no lesson, with the reason they are left out. */
export const LESSON_EXCLUSIONS: Record<string, string> = {
  'gates-that-do-not-measure.md::Current status': '状況の表',
  'running-it-once.md::How the three tasks ended': '経過の記述',
  'running-it-once.md::A gate behaving correctly, for contrast': '対照の事例',
  'running-it-once.md::A second run: batontime, 2026-10-18': '下位見出しの入れ物',
  'running-it-once.md::What the first run did NOT establish': '未確認事項の記述',
};

/** Supervisor lesson slug (after `supervisor_lesson:`) to kind. */
export const SUPERVISOR_LESSON_KINDS: Record<string, RejectionKind> = {
  'freeze-scope-of-sprawling-tasks': 'scope_growth',
  'answer-does-not-rewrite-criteria': 'requirement_replan',
  'protected-constraint-vs-approval': 'requirement_replan',
  'verify-followup-rows-count-as-unresolved': 'blocked_stop',
  'deleting-code-breaks-repo-wide-checks': 'ci_failure',
  'success-needs-positive-evidence': 'implementation_gap',
};

/**
 * Read the `##` and `###` headings of a Markdown file, skipping fenced code.
 *
 * @param file - File name / ファイル名
 * @param markdown - File content / 本文
 * @returns Headings in order / 見出し
 */
export function extractHeadings(file: string, markdown: string): LessonHeading[] {
  const out: LessonHeading[] = [];
  let fenced = false;
  for (const raw of markdown.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    const match = fenced ? null : /^#{2,3}\s+(.+?)\s*$/.exec(raw);
    if (match) out.push({ file, title: match[1]!, line: raw.trimEnd() });
  }
  return out;
}

/**
 * Split the headings into lessons (with their kind) and excluded ones.
 *
 * @param files - Lesson files / 教訓の文書
 * @param kinds - Mapping table / 対応表
 * @param exclusions - Exclusion table / 除外表
 * @returns Lessons and excluded headings / 教訓と除外
 * @throws When a mapping key matches no heading, so a rename cannot silently drop it / 鍵が当たらない場合
 */
export function buildCatalog(
  files: ReadonlyArray<{ file: string; markdown: string }>,
  kinds: Record<string, RejectionKind> = LESSON_KINDS,
  exclusions: Record<string, string> = LESSON_EXCLUSIONS,
) {
  const key = (h: LessonHeading) => `${h.file}::${h.title}`;
  const headings = files.flatMap((f) => extractHeadings(f.file, f.markdown));
  const present = new Set(headings.map(key));
  const missed = Object.keys(kinds).filter((k) => !present.has(k));
  if (missed.length > 0) throw new Error(`対応表の鍵が見出しに当たりません: ${missed.join(', ')}`);
  return {
    lessons: headings
      .filter((h) => !(key(h) in exclusions))
      .map((h) => ({ ...h, kind: kinds[key(h)] ?? null })),
    excluded: headings
      .filter((h) => key(h) in exclusions)
      .map((h) => ({ ...h, reason: exclusions[key(h)]! })),
  };
}

/**
 * The kind a supervisor lesson addresses.
 *
 * @param sourceId - `supervisor_lesson:<slug>` / 出どころID
 * @returns The mapped kind, or null when unmapped / 対応の種類
 */
export function supervisorLessonKind(sourceId: string | null): RejectionKind | null {
  return SUPERVISOR_LESSON_KINDS[(sourceId ?? '').replace('supervisor_lesson:', '')] ?? null;
}
