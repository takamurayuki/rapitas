/**
 * overlap-plan-files.test
 *
 * The overlap checks must read the plan's declared scope, not every file name
 * its prose happens to mention. On 2026-11-29 a plan that wrote "do not touch
 * prisma/schema/ or package.json" collided with every other task.
 */
import { describe, expect, test } from 'bun:test';
import { collectPlanFiles } from './auto-run/parallel/parallel-safety-rules';
import { overlapPlanFiles } from './overlap-plan-files';

const FENCE = (files: string[]) =>
  '```json:plan-declaration\n' + JSON.stringify({ version: 1, files }) + '\n```\n';

const PROSE =
  '## 変更予定ファイル\n' +
  '| `rapitas-backend/services/workflow/a.ts` | 変える |\n\n' +
  '## 範囲外\n' +
  '保護パスと `rapitas-backend/prisma/schema/workflow.prisma`、`rapitas-backend/package.json`、' +
  '`rapitas-frontend/messages/ja.json` は変更しません。\n';

describe('overlapPlanFiles', () => {
  test('with a declaration fence, only the declared files count', () => {
    const plan = PROSE + FENCE(['rapitas-backend/services/workflow/a.ts']);
    expect(overlapPlanFiles(plan)).toEqual(['rapitas-backend/services/workflow/a.ts']);
  });

  test('without a fence, the prose files still count (no declaration to trust)', () => {
    const files = overlapPlanFiles(PROSE);
    expect(files).toContain('rapitas-backend/services/workflow/a.ts');
    expect(files).toContain('rapitas-backend/package.json');
  });

  test('an empty fence falls back to the prose files rather than claiming nothing', () => {
    const files = overlapPlanFiles(PROSE + FENCE([]));
    expect(files).toContain('rapitas-backend/package.json');
  });

  test('no plan names no files', () => {
    expect(overlapPlanFiles(null)).toEqual([]);
  });
});

describe('collectPlanFiles uses the declared scope', () => {
  test('prose-only mentions of package.json and the schema are not plan files', () => {
    const set = collectPlanFiles(PROSE + FENCE(['rapitas-backend/services/workflow/a.ts']));
    expect(set.files).toEqual(['rapitas-backend/services/workflow/a.ts']);
  });

  test('a declared directory glob is still a pattern', () => {
    const set = collectPlanFiles(
      PROSE +
        FENCE([
          'rapitas-backend/services/workflow/a.ts',
          'rapitas-backend/services/workflow/auto-run/**',
        ]),
    );
    expect(set.patterns).toContain('rapitas-backend/services/workflow/auto-run/**');
    expect(set.files).not.toContain('rapitas-backend/package.json');
  });
});

describe('overlappingFiles with a declared glob', () => {
  test('a declared directory glob overlaps an open PR file under it', async () => {
    const { overlappingFiles } = await import('./auto-run/auto-run-scope-overlap');
    expect(
      overlappingFiles(
        ['rapitas-backend/services/workflow/**'],
        ['rapitas-backend/services/workflow/auto-run/x.ts'],
      ),
    ).toEqual(['rapitas-backend/services/workflow/auto-run/x.ts']);
    expect(
      overlappingFiles(
        ['rapitas-backend/services/workflow/**'],
        ['rapitas-frontend/src/app/page.tsx'],
      ),
    ).toEqual([]);
  });
});
