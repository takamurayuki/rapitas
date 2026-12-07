/**
 * runtime-scope.test
 *
 * The runtime smoke launches only the app its start command names. A change
 * outside that app (and outside the repository root, whose files configure
 * every package) cannot change what the smoke sees, so it skips the launch.
 */
import { describe, expect, test } from 'bun:test';
import { runtimeAppDir, runtimeTouchedBy } from './runtime-scope';

const FRONTEND = 'cd rapitas-frontend && npm run dev:runtime -- -p {port}';

describe('runtimeAppDir', () => {
  test.each([
    [FRONTEND, 'rapitas-frontend'],
    ['cd ./apps/web && bun dev --port {port}', 'apps/web'],
    ['cd "apps/my web" && bun dev', 'apps/my web'],
    ['npm run dev -- -p {port}', null],
    ['cd .. && npm run dev', null],
    ['cd /abs/path && npm run dev', null],
  ])('%s → %s', (start, dir) => {
    expect(runtimeAppDir(start)).toBe(dir);
  });
});

describe('runtimeTouchedBy', () => {
  test.each<[string, string[], boolean]>([
    [
      'backend only (1841 on 2026-12-07)',
      ['rapitas-backend/services/agents/session-cost-totals.ts'],
      false,
    ],
    [
      'backend and desktop',
      ['rapitas-backend/a.ts', 'rapitas-desktop/src-tauri/src/main.rs'],
      false,
    ],
    ['docs only', ['docs/adr/0010.md'], false],
    ['a frontend file', ['rapitas-backend/a.ts', 'rapitas-frontend/src/app/page.tsx'], true],
    ['a root file configures every package', ['package.json'], true],
    ['the root tsconfig the frontend extends', ['tsconfig.base.json'], true],
    ['Windows separators', ['rapitas-frontend\\src\\a.tsx'], true],
    ['a sibling with the same prefix', ['rapitas-frontend-old/a.ts'], false],
    ['no changed files: unknown, so run', [], true],
  ])('%s → %s', (_name, changed, expected) => {
    expect(runtimeTouchedBy(FRONTEND, changed)).toBe(expected);
  });

  test('an app at the repository root is touched by any change', () => {
    expect(runtimeTouchedBy('npm run dev -- -p {port}', ['rapitas-backend/a.ts'])).toBe(true);
  });
});
