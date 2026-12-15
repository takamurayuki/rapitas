/**
 * GitOperations — PR Commit-Type Label
 *
 * Picks one release-note label from a PR's commit subjects and adds it to the
 * PR (best-effort). Not responsible for creating the PR or defining labels.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../../../../../config/logger';
import { ghPath } from '../gh-cli-path';

// NOTE: execFile (array-args, no shell) so branch names are literal argv elements.
const execFileAsync = promisify(execFile);
const logger = createLogger('git-operations/pr-commit-label');

// Local git read; bounds a lock-contention hang.
const GIT_OP_TIMEOUT_MS = 60_000;
// `gh pr edit` hits the network.
const GH_TIMEOUT_MS = 120_000;

/** Labels this module may add; the mapping to sections lives in .github/release.yml. */
export type PrLabel =
  | 'enhancement'
  | 'bug'
  | 'performance'
  | 'refactor'
  | 'docs'
  | 'test'
  | 'chore';

// A Map, not an object literal: a subject like `constructor: x` must not hit a built-in key.
const LABEL_BY_TYPE = new Map<string, PrLabel>([
  ['feat', 'enhancement'],
  ['fix', 'bug'],
  ['perf', 'performance'],
  ['refactor', 'refactor'],
  ['docs', 'docs'],
  ['test', 'test'],
  ['chore', 'chore'],
  ['ci', 'chore'],
  ['style', 'chore'],
  ['build', 'chore'],
  ['revert', 'chore'],
]);

// Highest priority first: one PR gets exactly one label.
const LABEL_PRIORITY: readonly PrLabel[] = [
  'enhancement',
  'bug',
  'performance',
  'refactor',
  'docs',
  'test',
  'chore',
];

import {
  commitSafeTitle,
  fitCommitHeader,
} from '../../../../../../utils/common/task-commit-subject';

const CONVENTIONAL_SUBJECT = /^([a-z]+)(?:\([^()]*\))?!?: \S/;

// git folds newlines and trims the subject, so both sides are compared normalised.
const normalize = (subject: string): string => subject.replace(/\s+/g, ' ').trim();

/**
 * Rebuild the fixed `feat` subjects the system itself commits for a task, which
 * say nothing about the change's real kind.
 *
 * @param prTitle - PR title in `[Task-N] <task title>` form / PRタイトル
 * @returns The auto-commit subjects, or [] for any other title form / 自動コミットの件名（形式外は空）
 */
export function autoCommitSubjectsFor(prTitle: string): string[] {
  const match = normalize(prTitle).match(/^\[Task-(\d+)\] (.+)$/);
  if (!match) return [];
  const [, taskId, taskTitle] = match;
  // Workflow / post-execution commits use the first form, the approval path the second.
  // Older commits kept the title as written; newer ones use the commitlint-safe title.
  const safe = commitSafeTitle(taskTitle);
  const subjects = [`feat(task-${taskId}): ${taskTitle}`, `feat: ${taskTitle}`];
  if (safe !== taskTitle) subjects.push(`feat(task-${taskId}): ${safe}`, `feat: ${safe}`);
  // A long title is committed cut to the header limit (task 1875); match that form too.
  return [...new Set([...subjects, ...subjects.map(fitCommitHeader)])];
}

function topLabel(subjects: string[]): PrLabel | null {
  const found = new Set(
    subjects.map((s) => LABEL_BY_TYPE.get(s.match(CONVENTIONAL_SUBJECT)?.[1] ?? '')),
  );
  return LABEL_PRIORITY.find((label) => found.has(label)) ?? null;
}

/**
 * Decide the single label for a set of commit subjects. Auto-commit subjects are
 * ignored whenever another commit has a readable type, and used only otherwise.
 *
 * @param subjects - Commit subjects of the PR branch / PRブランチのコミット件名
 * @param autoSubjects - Fixed subjects from {@link autoCommitSubjectsFor} / 自動コミットの件名
 * @returns The label, or null when no type is readable / ラベル（読めなければ null）
 */
export function decidePrLabel(subjects: string[], autoSubjects: string[]): PrLabel | null {
  const auto = new Set(autoSubjects.map(normalize));
  const normalized = subjects.map(normalize);
  return topLabel(normalized.filter((s) => !auto.has(s))) ?? topLabel(normalized);
}

/**
 * Label a newly created PR from its commit types. Best-effort — every failure is
 * logged and swallowed so PR creation still succeeds.
 *
 * @param cwd - Repository directory / リポジトリのディレクトリ
 * @param prNumber - Newly created PR number / 作成したPR番号
 * @param prTitle - PR title (identifies the auto commit) / PRタイトル
 * @param baseBranch - PR base branch / ベースブランチ
 * @param headBranch - Branch actually pushed / push したブランチ
 */
export async function applyPrCommitLabel(
  cwd: string,
  prNumber: number,
  prTitle: string,
  baseBranch: string,
  headBranch: string,
): Promise<void> {
  let label: PrLabel | null;
  try {
    // The pushed ref, not HEAD: cwd may be a shared checkout sitting on another branch.
    // --first-parent --no-merges keeps commits merged in from the base out of the verdict.
    const { stdout } = await execFileAsync(
      'git',
      [
        'log',
        '--first-parent',
        '--no-merges',
        '--format=%s',
        `origin/${baseBranch}..refs/heads/${headBranch}`,
        '--',
      ],
      { cwd, encoding: 'utf8', timeout: GIT_OP_TIMEOUT_MS },
    );
    label = decidePrLabel(stdout.split('\n').filter(Boolean), autoCommitSubjectsFor(prTitle));
  } catch (err) {
    logger.warn(
      { err, prNumber },
      `[createPullRequest] Failed to read commit subjects for PR #${prNumber} — no label added`,
    );
    return;
  }
  if (!label) {
    logger.info(`[createPullRequest] No readable commit type for PR #${prNumber} — no label added`);
    return;
  }
  try {
    // `gh pr edit` fails on an undefined label instead of silently creating it.
    await execFileAsync(ghPath(), ['pr', 'edit', String(prNumber), '--add-label', label], {
      cwd,
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
    });
    logger.info(`[createPullRequest] Added label "${label}" to PR #${prNumber}`);
  } catch (err) {
    logger.warn(
      { err, prNumber },
      `[createPullRequest] Failed to add label "${label}" to PR #${prNumber}`,
    );
  }
}
