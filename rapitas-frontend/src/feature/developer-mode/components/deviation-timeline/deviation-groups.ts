/**
 * deviation-groups
 *
 * Turns the chronological deviation entries into three groups a person can read
 * at a glance: files changed outside the plan (one row per file), planned files
 * that were not changed, and out-of-plan commands / HTTP calls. Pure; does not
 * fetch or classify (the backend classifies).
 */
import type { DeviationEntry } from './deviation-timeline.types';

/** One file changed outside the plan, with every entry that touched it. */
export interface OutOfPlanFile {
  path: string;
  name: string;
  dir: string;
  entries: DeviationEntry[];
}

/** One planned file (or pattern) that no recorded change touched. */
export interface MissingPlannedFile {
  path: string;
  entry: DeviationEntry;
}

export interface DeviationGroups {
  outFiles: OutOfPlanFile[];
  missing: MissingPlannedFile[];
  outOps: DeviationEntry[];
}

/**
 * Repository-relative path from a recorded file change such as
 * "Edit: C:\Projects\rapitas\.worktrees\task-1615-x\rapitas-backend\a.ts".
 *
 * @param display - Masked display string / 表示用の文字列
 * @returns Path relative to the worktree, with forward slashes / worktree からの相対パス
 */
export function filePathOf(display: string): string {
  const raw = display.replace(/^[A-Za-z]+:\s+/, '').trim();
  const slashed = raw.replace(/\\/g, '/');
  const inWorktree = /\/\.worktrees\/[^/]+\/(.+)$/.exec(slashed);
  if (inWorktree) return inWorktree[1];
  const inRepo = /\/rapitas\/((?:rapitas-|scripts\/|docs\/|\.claude\/|\.github\/).+)$/.exec(
    slashed,
  );
  return inRepo ? inRepo[1] : slashed;
}

/**
 * First line of a recorded command, without the tool prefix, for a one-line row.
 *
 * @param display - Masked display string / 表示用の文字列
 * @param max - Longest summary kept / 最大文字数
 * @returns One-line summary / 1行の要約
 */
export function commandSummary(display: string, max = 120): string {
  const firstLine = display
    .replace(/^[A-Za-z]+:\s+/, '')
    .split('\n')[0]
    .trim();
  return firstLine.length > max ? `${firstLine.slice(0, max - 1)}…` : firstLine;
}

/**
 * Group deviation entries by what a reviewer needs to decide.
 *
 * @param entries - Timeline entries in chronological order / 時系列のエントリ
 * @returns The three groups, each keeping chronological order / 3つのまとまり
 */
export function groupDeviations(entries: readonly DeviationEntry[]): DeviationGroups {
  const files = new Map<string, OutOfPlanFile>();
  const missing: MissingPlannedFile[] = [];
  const outOps: DeviationEntry[] = [];
  for (const entry of entries) {
    if (entry.category === 'planned_not_executed') {
      missing.push({ path: entry.declaredItem ?? entry.display, entry });
    } else if (entry.category === 'out_of_plan' && entry.kind === 'file_change') {
      const path = filePathOf(entry.display);
      const existing = files.get(path);
      if (existing) existing.entries.push(entry);
      else {
        const cut = path.lastIndexOf('/');
        files.set(path, {
          path,
          name: cut >= 0 ? path.slice(cut + 1) : path,
          dir: cut >= 0 ? path.slice(0, cut) : '',
          entries: [entry],
        });
      }
    } else if (entry.category === 'out_of_plan') {
      outOps.push(entry);
    }
  }
  return { outFiles: [...files.values()], missing, outOps };
}
