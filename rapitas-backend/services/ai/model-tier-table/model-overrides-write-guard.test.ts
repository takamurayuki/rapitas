/**
 * model-overrides-write-guard.test
 *
 * Which callers may write the production overrides files: the decision itself
 * (module, cwd, entry script) and the two production entry points that reach it.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const error = mock((_fields: Record<string, unknown>, _message?: string) => {});
const logger = { info: () => {}, error, warn: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

// NOTE: dynamic imports — static imports are hoisted above mock.module and would bind the real logger.
const { assertModelOverridesWritable } = await import('./model-overrides-write-guard');
const { setModelOverridesDirForTest } = await import('./model-overrides-store');
const { runDailyModelDiscovery } = await import('../model-discovery/new-model-discovery');
const { createDefaultDeps } = await import('../model-discovery/new-model-discovery-deps');
const { makeWorld } = await import('../model-discovery/new-model-discovery.fixtures');

const originalCwd = process.cwd();
let root: string;
/** Production-shaped, but under a scratch root: the real data directory is never a target here. */
const prodDir = () => join(root, 'rapitas-desktop', '.data');
const primary = () => join(root, 'primary');
const copyDir = () => join(root, '.worktrees', 'x');
const clean = () => ({ cwd: primary(), entry: join(primary(), 'index.ts') });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'model-overrides-guard-'));
  error.mockClear();
});
afterEach(() => {
  process.chdir(originalCwd); // before rm: Windows cannot delete the cwd
  setModelOverridesDirForTest(null);
  rmSync(root, { recursive: true, force: true });
});

describe('assertModelOverridesWritable', () => {
  test('allows production writes from the primary checkout', () => {
    expect(() => assertModelOverridesWritable(prodDir(), primary(), clean())).not.toThrow();
    expect(error).not.toHaveBeenCalled();
  });

  test('refuses when the writing module is in a working copy', () => {
    expect(() => assertModelOverridesWritable(prodDir(), copyDir(), clean())).toThrow();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toEqual({ targetDir: prodDir(), sources: ['module'] });
  });

  test('refuses when only the cwd is in a working copy', () => {
    const runtime = { ...clean(), cwd: copyDir() };
    expect(() => assertModelOverridesWritable(prodDir(), primary(), runtime)).toThrow();
    expect(error.mock.calls[0]?.[0]).toEqual({ targetDir: prodDir(), sources: ['cwd'] });
  });

  test('refuses when the entry script is in a working copy', () => {
    const entry = join(root, '.verification-logs', 'verify-1', 'mutations.cjs');
    const runtime = { ...clean(), entry };
    expect(() => assertModelOverridesWritable(prodDir(), primary(), runtime)).toThrow();
    expect(error.mock.calls[0]?.[0]).toEqual({ targetDir: prodDir(), sources: ['entry'] });
  });

  test("allows the working copy's own data directory", () => {
    const own = join(copyDir(), 'rapitas-desktop', '.data');
    expect(() => assertModelOverridesWritable(own, copyDir())).not.toThrow();
    expect(error).not.toHaveBeenCalled();
  });

  test('matches working copy segments exactly', () => {
    const near = join(root, 'x.worktrees', '.verification-logs-old');
    const runtime = { cwd: near, entry: join(near, 'a.ts') };
    expect(() => assertModelOverridesWritable(prodDir(), near, runtime)).not.toThrow();
  });

  test('compares path segments per platform', () => {
    const upper = join(root, 'Rapitas-Desktop', '.DATA');
    const runtime = { ...clean(), cwd: join(root, '.WorkTrees', 'x') };
    const attempt = () => assertModelOverridesWritable(upper, primary(), runtime);
    if (process.platform === 'win32') expect(attempt).toThrow();
    else expect(attempt).not.toThrow();
  });
});

describe('production entry points', () => {
  const enterWorkingCopy = () => {
    mkdirSync(copyDir(), { recursive: true });
    process.chdir(copyDir());
  };

  test('daily discovery leaves roles unchanged when the write is refused', async () => {
    mkdirSync(prodDir(), { recursive: true });
    const historyPath = join(prodDir(), 'model-overrides-history.ndjson');
    const intent = `${JSON.stringify({
      at: '2026-12-22T07:00:00.000Z',
      fromModelId: 'claude-sonnet-5-5',
      toModelId: 'claude-sonnet-5-6',
      role: 'table',
      state: 'intent',
    })}\n`;
    writeFileSync(historyPath, intent);
    const world = makeWorld({ roles: [{ role: 'implementer', modelId: 'claude-sonnet-5-5' }] });
    setModelOverridesDirForTest(prodDir());
    enterWorkingCopy();

    await runDailyModelDiscovery(world.deps);

    expect(world.roles).toEqual([{ role: 'implementer', modelId: 'claude-sonnet-5-5' }]);
    expect(existsSync(join(prodDir(), 'model-overrides.json'))).toBe(false);
    expect(readFileSync(historyPath, 'utf8')).toBe(intent);
  });

  test('default deps appendHistory is refused from a working copy', () => {
    setModelOverridesDirForTest(prodDir());
    enterWorkingCopy();
    expect(() =>
      createDefaultDeps().appendHistory({ fromModelId: 'a', toModelId: 'b', role: 'table' }),
    ).toThrow();
    expect(existsSync(prodDir())).toBe(false);
  });
});
