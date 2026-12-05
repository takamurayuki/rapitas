/**
 * pre-pr-base-sync-caches.test.ts
 *
 * Tests that the pre-PR base sync clears stale Next.js build output before it
 * merges, so the re-verify and the pre-push typecheck never read a cache built
 * for another tree. Uses a throwaway temp directory and injected git stubs.
 */
import { describe, it, expect, mock, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearNextBuildCaches } from './pre-pr-base-sync-caches';
import { syncBaseIntoBranch, type BaseSyncDeps } from './pre-pr-base-sync';

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function worktreeWithNextOutput(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'base-sync-caches-'));
  made.push(root);
  const types = join(root, 'rapitas-frontend', '.next', 'dev', 'types');
  await mkdir(types, { recursive: true });
  await writeFile(join(types, 'routes.d.ts'), 'type AppRoutes = "/stale"');
  await mkdir(join(root, 'rapitas-frontend', 'src'), { recursive: true });
  await writeFile(join(root, 'rapitas-frontend', 'src', 'keep.ts'), 'export {}');
  return root;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

describe('clearNextBuildCaches', () => {
  it('removes .next and leaves the sources alone', async () => {
    const root = await worktreeWithNextOutput();
    await clearNextBuildCaches(root);
    expect(await exists(join(root, 'rapitas-frontend', '.next'))).toBe(false);
    expect(await exists(join(root, 'rapitas-frontend', 'src', 'keep.ts'))).toBe(true);
  });

  it('does not throw when a directory cannot be removed', async () => {
    const cleared = await clearNextBuildCaches('/wt', async () => {
      throw new Error('EBUSY');
    });
    expect(cleared).toEqual([]);
  });
});

describe('syncBaseIntoBranch clears stale build output', () => {
  it('removes .next before the merge, so the re-verify builds from the merged tree', async () => {
    const root = await worktreeWithNextOutput();
    let cacheAtMerge: boolean | null = null;
    const runGit: BaseSyncDeps['runGit'] = async (args) => {
      if (args[0] === 'merge') {
        cacheAtMerge = await exists(join(root, 'rapitas-frontend', '.next'));
        return 'Merge made by the ort strategy.';
      }
      if (args[0] === 'diff') return 'a.ts';
      return '';
    };
    const result = await syncBaseIntoBranch({
      gitCwd: root,
      baseBranch: 'develop',
      taskId: 1801,
      deps: {
        runGit,
        resolveConflicts: mock().mockResolvedValue(false),
        runVerify: mock().mockResolvedValue(true),
      },
    });
    expect(result.status).toBe('clean');
    expect(cacheAtMerge).toBe(false);
  });
});
