/**
 * repo-theme-selection
 *
 * Shared by the self-improvement jobs that file tasks: which auto-run themes
 * are eligible for a job, and which one receives a task for a given repository.
 * Not responsible for what is filed or for reading gh alerts or PRs.
 */
import { prisma } from '../../config/database';
import type { BacklogJobKind } from '../scheduling/backlog-schedule-service';
import { getDisabledThemeIds } from '../scheduling/theme-backlog-override-service';
import { pickTargetTheme } from './security-alert-tasks';

/** The theme lookups a filing job needs; jobs expose them as injectable deps. */
export interface ThemeSelectionDeps {
  /** `owner/name` of the repo at `workingDirectory`, or null. */
  resolveRepo(workingDirectory?: string): Promise<string | null>;
  /** Themes whose auto-run is enabled and not switched off for the job. */
  listEnabledThemes(): Promise<{ id: number; workingDirectory: string }[]>;
}

/** A theme whose repository could not be resolved, with why. */
export interface ThemeResolveFailure {
  themeId: number;
  reason: string;
}

/** Outcome of the theme choice; `failures` lists every theme that could not be resolved. */
export interface ThemeSelection {
  themeId: number | null;
  failures: ThemeResolveFailure[];
}

/**
 * Picks the theme that receives a task for `repo`.
 *
 * Themes are tried in ascending id and the first match wins. A theme whose repo
 * cannot be resolved is recorded in `failures` and skipped, so another theme can
 * still decide the target. `themeId: null` with failures means the answer is
 * unknown (a failed theme might have matched); `null` without failures means no
 * theme belongs to the repo. Callers must tell the two apart.
 *
 * @param deps - Theme list and repo resolver / テーマ一覧とリポジトリ解決
 * @param repo - `owner/name` the task is about / 対象リポジトリ
 * @returns The chosen theme id (or null) and the themes that failed to resolve / 選択結果
 */
export async function chooseTargetTheme(
  deps: ThemeSelectionDeps,
  repo: string,
): Promise<ThemeSelection> {
  const themes = [...(await deps.listEnabledThemes())].sort((a, b) => a.id - b.id);
  const failures: ThemeResolveFailure[] = [];
  for (const t of themes) {
    let themeRepo: string | null;
    try {
      themeRepo = await deps.resolveRepo(t.workingDirectory);
    } catch (err) {
      // NOTE: Kept, not dropped: the failure is reported with the result, and when no
      // other theme matches it turns the whole run into a failure.
      failures.push({ themeId: t.id, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (pickTargetTheme([{ id: t.id, repo: themeRepo, enabled: true }], repo) !== null) {
      return { themeId: t.id, failures };
    }
  }
  return { themeId: null, failures };
}

/**
 * Formats failed themes for a failure reason or a log line.
 *
 * @param failures - Themes that could not be resolved / 解決に失敗したテーマ
 * @returns `theme 1: reason; theme 2: reason` / 理由付きの文字列
 */
export function describeThemeFailures(failures: ThemeResolveFailure[]): string {
  return failures.map((f) => `theme ${f.themeId}: ${f.reason}`).join('; ');
}

/**
 * Reads the themes with auto-run on that the job is not switched off for.
 *
 * @param jobKind - Backlog job kind used for the per-theme off switch / ジョブ種別
 * @returns Theme ids with their working directories / テーマ一覧
 */
export async function listAutoRunThemes(
  jobKind: BacklogJobKind,
): Promise<{ id: number; workingDirectory: string }[]> {
  const [runs, disabled] = await Promise.all([
    prisma.themeAutoRun.findMany({ where: { enabled: true }, select: { themeId: true } }),
    getDisabledThemeIds(jobKind),
  ]);
  const ids = runs.map((r) => r.themeId).filter((id) => !disabled.has(id));
  if (ids.length === 0) return [];
  const themes = await prisma.theme.findMany({
    where: { id: { in: ids }, workingDirectory: { not: null } },
    select: { id: true, workingDirectory: true },
  });
  return themes.flatMap((t) =>
    t.workingDirectory ? [{ id: t.id, workingDirectory: t.workingDirectory }] : [],
  );
}
