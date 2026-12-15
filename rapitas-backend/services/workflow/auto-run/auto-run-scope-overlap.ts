/**
 * auto-run-scope-overlap
 *
 * Pure file-overlap checks between a candidate's plan files and the changed files of open auto-PRs
 * (task 573 B). Split out of auto-run-selection.ts (file-size limit) and re-exported there.
 */
import { globHits, isAppendOnlyManifest } from './parallel/conflict-prone-files';
import { timeStageSync } from './tick/tick-stage-timer';
import type { ScopeOverlapContext } from './auto-run-selection-types';

/**
 * Path-boundary-safe file match: equal, or one is the other's `/`-suffix.
 * Suffix matching absorbs repo-relative vs package-relative depth differences
 * (`rapitas-backend/services/a.ts` vs `services/a.ts`) without the false
 * positive of a bare endsWith (`foo/ab.ts` must NOT match `b.ts`).
 */
// NOTE: A plan line that names only one of these names (no directory) says nothing
// about WHICH file it means — there are hundreds of `index.ts`. Suffix matching it
// against every `.../index.ts` refused every candidate next to a task whose plan
// mentioned a bare `index.ts` (2026-11-29: six urgent tasks kept out of a slot).
const GENERIC_BASENAMES = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.cjs',
  'index.mjs',
  'types.ts',
  'utils.ts',
  'constants.ts',
  'page.tsx',
  'layout.tsx',
  'route.ts',
  'readme.md',
]);

function fileMatches(a: string, b: string): boolean {
  if (a === b) return true;
  // NOTE: Plan files now come from the declaration fence when present, which may hold globs
  // (`services/workflow/**`). Without this a declared directory would overlap nothing.
  if (a.includes('*')) return globHits(a, b);
  if (b.includes('*')) return globHits(b, a);
  const bareGeneric = (p: string) => !p.includes('/') && GENERIC_BASENAMES.has(p.toLowerCase());
  if (bareGeneric(a) || bareGeneric(b)) return false;
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * Open-PR files that overlap the plan's file list (task 573 B). Both sides are
 * normalized to `/` separators; plan DIRECTORY tokens (trailing `/`) are
 * excluded on purpose — directory-granularity matching on shared dirs like
 * `services/` would defer every candidate and starve the theme. Pure.
 *
 * @param planFiles - parsePlanFiles output for a candidate's plan / 計画のファイル一覧
 * @param openPrFiles - Union of open auto-PR changed files / オープンPRの変更ファイル
 * @returns The overlapping open-PR file paths (deduped) / 重複ファイル一覧
 */
export function overlappingFiles(planFiles: string[], openPrFiles: string[]): string[] {
  const plan = planFiles
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => f.length > 0 && !f.endsWith('/') && !isAppendOnlyManifest(f));
  const out = new Set<string>();
  for (const prFile of openPrFiles) {
    const pr = prFile.replace(/\\/g, '/');
    // NOTE: Append-only gate lists never count as an overlap, on either side (task 1812).
    if (isAppendOnlyManifest(pr)) continue;
    if (plan.some((p) => fileMatches(p, pr))) out.add(pr);
  }
  return [...out];
}

/**
 * The open-PR files a candidate is judged against: every open PR except the
 * candidate's own. A task returned to `todo` with its PR still open would
 * otherwise overlap itself and be passed over forever.
 *
 * @param scope - Open-PR context / オープンPRの文脈
 * @param taskId - Candidate task / 候補のタスクID
 * @returns Files of the other open PRs (deduped) / 自分以外のオープンPRの変更ファイル
 */
export function openPrFilesExcept(
  scope: Pick<ScopeOverlapContext, 'openPrFiles' | 'openPrs'>,
  taskId: number,
): string[] {
  if (!scope.openPrs) return scope.openPrFiles;
  return [...new Set(scope.openPrs.filter((pr) => pr.taskId !== taskId).flatMap((pr) => pr.files))];
}

/**
 * Whether a candidate's plan files overlap any open auto-PR's changed files.
 * Pure wrapper over {@link overlappingFiles}.
 *
 * @param planFiles - parsePlanFiles output for a candidate's plan / 計画のファイル一覧
 * @param openPrFiles - Union of open auto-PR changed files / オープンPRの変更ファイル
 * @returns True when at least one file overlaps / 重複があればtrue
 */
export function hasScopeOverlap(planFiles: string[], openPrFiles: string[]): boolean {
  // NOTE: Timed here, not at the three callers (selection walk, parallel walk, CI-wait filter),
  // so every open-PR comparison of a tick counts as overlap_judge (task 1673).
  return timeStageSync('overlap_judge', () => overlappingFiles(planFiles, openPrFiles).length > 0);
}
