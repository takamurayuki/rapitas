/**
 * auto-run-scope-overlap.generic-basename.test
 *
 * A plan line that names only a generic file name (`index.ts`) must not count
 * as overlapping every `.../index.ts` in the repository. On 2026-11-29 a bare
 * `index.ts` in task 1575's plan kept every urgent task out of the second slot.
 */
import { describe, expect, test } from 'bun:test';
import { overlappingFiles } from './auto-run-scope-overlap';

describe('overlappingFiles with a bare generic file name', () => {
  test('a bare index.ts does not overlap an unrelated directory index.ts', () => {
    expect(overlappingFiles(['index.ts'], ['rapitas-backend/routes/tasks/index.ts'])).toEqual([]);
    expect(overlappingFiles(['rapitas-backend/routes/tasks/index.ts'], ['index.ts'])).toEqual([]);
  });

  test('other generic names are not matched by name alone either', () => {
    for (const name of ['index.tsx', 'types.ts', 'utils.ts', 'page.tsx', 'layout.tsx']) {
      expect(overlappingFiles([name], [`rapitas-frontend/src/app/a/${name}`])).toEqual([]);
    }
  });

  test('a bare distinctive file name still overlaps its full path', () => {
    expect(
      overlappingFiles(
        ['stop-task-agents.ts'],
        ['rapitas-backend/services/agents/stop-task-agents.ts'],
      ),
    ).toEqual(['rapitas-backend/services/agents/stop-task-agents.ts']);
  });

  test('index.ts with its directory still overlaps the same file', () => {
    expect(
      overlappingFiles(
        ['services/agents/process-kill/index.ts'],
        ['rapitas-backend/services/agents/process-kill/index.ts'],
      ),
    ).toEqual(['rapitas-backend/services/agents/process-kill/index.ts']);
    expect(overlappingFiles(['index.ts'], ['index.ts'])).toEqual(['index.ts']);
  });

  test('index.ts in different directories does not overlap', () => {
    expect(
      overlappingFiles(
        ['services/agents/process-kill/index.ts'],
        ['rapitas-backend/routes/tasks/index.ts'],
      ),
    ).toEqual([]);
  });
});
