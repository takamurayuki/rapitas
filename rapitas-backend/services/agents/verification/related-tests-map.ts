/**
 * related-tests-map
 *
 * Data table of "changing files under this prefix also runs this test", for tests
 * that exercise a flow end to end and so share no basename with the files they
 * guard. Not responsible for the basename convention (see related-tests.ts).
 */
import { existsSync } from 'fs';
import { join } from 'path';

/** One row: a changed-file prefix and the tests it pulls in. Both relative to projectRoot, `/`-separated. */
export interface RelatedTestMapEntry {
  prefix: string;
  tests: string[];
}

/**
 * NOTE: Tasks 1914 and 1919 passed verification and the diff review, then failed CI
 * `Test Backend` on this whole-flow test, because it never imports a file-save/ file.
 */
export const RELATED_TEST_MAP: RelatedTestMapEntry[] = [
  {
    prefix: 'routes/workflow/handlers/file-save/',
    tests: ['routes/workflow/workflow-auto-commit.stages.test.ts'],
  },
];

/**
 * Looks up the mapped tests for changed SOURCE files, split by whether they exist.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param sources - Changed non-test files relative to projectRoot / 変更ソース
 * @returns `found` (exist) and `missing` (mapped but absent), deduped, relative / 実在と不在
 */
export function findMappedTests(
  projectRoot: string,
  sources: string[],
): { found: string[]; missing: string[] } {
  const found = new Set<string>();
  const missing = new Set<string>();
  for (const raw of sources) {
    const file = raw.replace(/\\/g, '/');
    for (const entry of RELATED_TEST_MAP) {
      if (!file.startsWith(entry.prefix)) continue;
      for (const test of entry.tests) {
        (existsSync(join(projectRoot, test)) ? found : missing).add(test);
      }
    }
  }
  return { found: [...found].sort(), missing: [...missing].sort() };
}
