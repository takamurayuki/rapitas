/**
 * requirement-intake-defaults
 *
 * The real DB/filesystem collaborators of the requirement intake. Not
 * responsible for deciding what to file (requirement-intake-job.ts).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { prisma } from '../../config/database';
import { createTask } from '../task/task-mutations';
import { getDisabledThemeIds } from './theme-backlog-override-service';
import {
  readRequirementsFile,
  readDesignFile,
  hasProjectRootFile,
} from './requirements-document-reader';
import { hasVisualRules } from '../workflow/visual-direction/visual-rules-project';
import { RUNTIME_CONFIG_FILE, BOOTSTRAP_TASK_PREFIX } from '../organization/project-bootstrap-task';
import { reportIntakeOutcome } from './requirement-intake-outcome';
import type { RequirementIntakeDeps } from './requirement-intake-types';
import { DRIFT_TASK_PREFIX, type DriftTaskPayload } from '../organization/spec-drift';
import {
  fileHeldDriftTask,
  isWaitedTitle,
  syncDriftDependencies,
} from './requirement-intake-drift-deps';
import { holdUnstartedDocs } from './requirement-intake-drift-hold';

/** Upper bound on themes scanned per run. */
const MAX_THEMES = 50;

/** Statuses that mean a filed task has not been worked yet. */
const UNSTARTED_STATUSES = ['todo', 'draft'] as const;

/**
 * The tasks that count against the per-theme unstarted cap.
 *
 * `autoRunExcluded` is left out because the cap keeps filing proportional to
 * THROUGHPUT, and a task auto-run will never select is not in the pipeline —
 * counting it only removes headroom that never comes back. Measured
 * 2026-10-17, the first run after screens began gating features: all six of
 * ContextFlow's unstarted tasks were excluded, so its headroom was
 * permanently zero and its eight screen tasks could never be filed. The theme
 * filed nothing at all, with no exit that did not involve a human.
 *
 * @param themeId - Theme being scanned / 対象テーマ
 * @returns The Prisma `where` for the count / 件数クエリの where
 */
export function unstartedTaskFilter(themeId: number): {
  themeId: number;
  status: { in: string[] };
  autoRunExcluded: false;
} {
  return { themeId, status: { in: [...UNSTARTED_STATUSES] }, autoRunExcluded: false };
}

/**
 * Root files whose presence means dependencies can be installed here.
 *
 * A project scaffolded as documents-only has none of these, which is the state
 * the environment-setup task exists to leave behind.
 */
const MANIFEST_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'Cargo.toml',
  'pyproject.toml',
  'go.mod',
] as const;

/**
 * Build the production collaborators.
 *
 * @param themeId - Restrict the scan to this one theme; omit for all / 対象を1テーマに絞る
 * @returns Deps backed by the real DB and filesystem / 実環境の依存
 */
export function defaultRequirementIntakeDeps(themeId?: number): RequirementIntakeDeps {
  return {
    reportOutcome: reportIntakeOutcome,
    listThemes: async () => {
      const disabled = await getDisabledThemeIds('requirement_intake');
      // NOTE: Filtered in the query, not after it: `take` would drop a theme past the bound.
      if (themeId !== undefined && disabled.has(themeId)) return [];
      return prisma.theme.findMany({
        where: {
          workingDirectory: { not: null },
          ...(themeId !== undefined
            ? { id: themeId }
            : disabled.size > 0
              ? { id: { notIn: [...disabled] } }
              : {}),
        },
        select: {
          id: true,
          workingDirectory: true,
          defaultBranch: true,
          runtimeConfigJson: true,
        },
        take: MAX_THEMES,
      });
    },
    readRequirements: readRequirementsFile,
    readDesign: readDesignFile,
    // Checked on the real filesystem rather than through git: the question is
    // whether an install can run HERE, which only the working tree answers.
    hasProjectManifest: (dir) => MANIFEST_FILES.some((f) => existsSync(join(dir, f))),
    hasRuntimeConfigFile: (dir, branch) => hasProjectRootFile(dir, RUNTIME_CONFIG_FILE, branch),
    hasVisualRules,
    listExistingTitles: async (id) => {
      const rows = await prisma.task.findMany({
        where: { themeId: id },
        select: { title: true },
      });
      return rows.map((r) => r.title);
    },
    countUnstartedTasks: (id) => prisma.task.count({ where: unstartedTaskFilter(id) }),
    // An unfinished setup task means the theme is legitimately waiting; zero
    // unfinished ones mean the wait has no exit (see requirement-intake-outcome).
    isBootstrapTaskFinished: async (id) =>
      (await prisma.task.count({
        where: {
          themeId: id,
          title: { startsWith: BOOTSTRAP_TASK_PREFIX },
          status: { in: [...UNSTARTED_STATUSES] },
        },
      })) === 0,
    // NOTE: markAutoCreated is deliberately not called — flagging these as
    // backlog-created would make the auto-run exhaustion check ignore them.
    // The [DOC] follow-up is filed held, so it cannot start before its
    // prerequisites are registered. An existing one is held before a task it has
    // to wait for is inserted; a failed hold fails this filing (retried next run).
    createTask: async (payload) => {
      if (payload.title.startsWith(DRIFT_TASK_PREFIX)) {
        return fileHeldDriftTask(payload as DriftTaskPayload);
      }
      if (isWaitedTitle(payload.title)) await holdUnstartedDocs(payload.themeId);
      return createTask(prisma, { ...payload, status: 'todo' });
    },
    syncDriftDependencies,
  };
}
