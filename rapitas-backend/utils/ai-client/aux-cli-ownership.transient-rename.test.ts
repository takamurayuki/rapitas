/**
 * aux-cli-ownership.transient-rename.test
 *
 * 2026-11-29 11:36: one Windows rename of the ownership temp file failed with EPERM
 * (an indexer or virus scan touching the file). The registry memoised that error and
 * threw it on every later call, so Rapi's chat answered 「送信できませんでした」 until
 * the backend restarted. A failed rename leaves the old file intact, so it must be
 * retried and must not poison the registry.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realFs from 'node:fs/promises';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let renameFailures = 0;
const renameMock = mock(async (from: string, to: string) => {
  if (renameFailures > 0) {
    renameFailures--;
    const err = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException;
    err.code = 'EPERM';
    throw err;
  }
  // node:fs is not mocked; realFs.rename would be this mock again (live binding).
  renameSync(from, to);
});
mock.module('node:fs/promises', () => ({ ...realFs, rename: renameMock }));

const { createOwnershipRegistry } = await import('./aux-cli-ownership');

const dir = mkdtempSync(join(tmpdir(), 'aux-own-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const freshPath = () => join(dir, `own-${n++}.json`);

beforeEach(() => {
  renameFailures = 0;
  renameMock.mockClear();
});

describe('ownership registry and a transient rename failure', () => {
  test('a rename that fails once with EPERM is retried and the write succeeds', async () => {
    const registry = createOwnershipRegistry(freshPath());
    renameFailures = 1;
    await registry.recordLaunchIntent('a');
    expect(renameMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect((await registry.snapshot()).map((r) => r.executionToken)).toEqual(['a']);
  });

  test('a rename that keeps failing rejects that call but does not poison later calls', async () => {
    const registry = createOwnershipRegistry(freshPath());
    await registry.recordLaunchIntent('first');
    renameFailures = 100;
    await expect(registry.recordLaunchIntent('second')).rejects.toThrow(/EPERM/);
    renameFailures = 0;
    await registry.recordLaunchIntent('third');
    expect((await registry.snapshot()).map((r) => r.executionToken)).toEqual(['first', 'third']);
  });
});
