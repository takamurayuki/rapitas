/**
 * isolate-restart-wait
 *
 * Gives a test file its own empty RAPITAS_DATA_DIR so the dispatch it drives
 * cannot be held by a restart wait of the backend running on this machine
 * (`~/.rapitas/.auto-restart-wait.json`). Not for tests of the wait itself.
 */
import { afterAll, beforeAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetRestartWaitCache } from '../../services/scheduling/auto-restart-merged-code/restart-wait';

/**
 * Register the isolation for the calling test file. Import this module with
 * `await import` after the file's `mock.module` calls.
 */
export function isolateRestartWait(): void {
  let dir = '';
  let before: string | undefined;

  beforeAll(() => {
    before = process.env.RAPITAS_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), 'rapitas-no-restart-wait-'));
    process.env.RAPITAS_DATA_DIR = dir;
    resetRestartWaitCache();
  });

  afterAll(() => {
    if (before === undefined) delete process.env.RAPITAS_DATA_DIR;
    else process.env.RAPITAS_DATA_DIR = before;
    resetRestartWaitCache();
    rmSync(dir, { recursive: true, force: true });
  });
}
