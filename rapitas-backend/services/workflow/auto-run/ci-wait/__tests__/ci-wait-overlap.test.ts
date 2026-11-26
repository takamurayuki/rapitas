/**
 * ci-wait-overlap.test
 *
 * Task 1554, example-table row 2: once CI-waiting task A has left the theme's
 * running set, its open PR must still feed the scope-overlap guard, so a
 * candidate B whose plan touches the PR's files is deferred while a
 * non-overlapping candidate stays selectable. The open-PR lookup reads
 * GitHubPullRequest rows by linkedTaskId and never ThemeAutoRun.currentTaskId —
 * the fake prisma below has no themeAutoRun model at all to prove it.
 * The known fail-open (gh failure → no files → no defer) is pinned as well.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import {
  clearPrFilesCache,
  getOpenAutoPrsForTheme,
  getPrChangedFiles,
  type PrFilesDeps,
} from '../../open-pr-files-cache';
import { overlappingFiles } from '../../auto-run-selection';

const THEME = 49;
const A = 1530;
const PR = 1746;
const CWD = '/repo';
const PR_FILES = ['rapitas-backend/services/workflow/workflow-runner.ts'];

const prisma = {
  task: { findMany: async () => [{ id: A }, { id: 1531 }, { id: 1532 }] },
  gitHubPullRequest: {
    findMany: async ({ where }: { where: { state: string; linkedTaskId: { in: number[] } } }) =>
      where.state === 'open' && where.linkedTaskId.in.includes(A)
        ? [{ prNumber: PR, linkedTaskId: A, createdAt: new Date() }]
        : [],
  },
  theme: { findUnique: async () => ({ workingDirectory: CWD }) },
} as unknown as PrismaClient;

function ghReturning(files: string[]): PrFilesDeps {
  return {
    execGh: async () => JSON.stringify({ state: 'OPEN', files: files.map((path) => ({ path })) }),
    now: () => 0,
  };
}

beforeEach(() => clearPrFilesCache());

describe('CI 待ちの A の PR と重なる候補 B は選ばれない（例の表 2 行目）', () => {
  test('currentTaskId から外れた A の PR も開いている PR として返る', async () => {
    const prs = await getOpenAutoPrsForTheme(prisma, THEME, ghReturning(PR_FILES));
    expect(prs.map((p) => ({ prNumber: p.prNumber, linkedTaskId: p.linkedTaskId }))).toEqual([
      { prNumber: PR, linkedTaskId: A },
    ]);
  });

  test('B の計画が A の PR のファイルと重なれば defer 対象、重ならない B は対象外', async () => {
    const files = await getPrChangedFiles(CWD, PR, ghReturning(PR_FILES));
    expect(
      overlappingFiles(['rapitas-backend/services/workflow/workflow-runner.ts'], files),
    ).toEqual(PR_FILES);
    expect(overlappingFiles(['rapitas-frontend/src/app/page.tsx'], files)).toEqual([]);
  });

  test('既知の fail-open: gh が失敗するとファイルが空になり、重なる B も defer されない', async () => {
    const failing: PrFilesDeps = {
      execGh: async () => {
        throw new Error('gh: network down');
      },
      now: () => 0,
    };
    const files = await getPrChangedFiles(CWD, PR, failing);
    expect(files).toEqual([]);
    expect(overlappingFiles(PR_FILES, files)).toEqual([]);
  });
});
