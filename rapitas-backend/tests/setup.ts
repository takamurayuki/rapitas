/**
 * Test preload
 *
 * Process-wide settings every `bun test` run needs before any test file loads.
 */
import { afterAll } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { shutdownPersistentReader } from '../../scripts/process-kill/table/persistent-reader.cjs';
import { allowIdentityReader } from '../../scripts/process-kill/table/reader-enablement.cjs';
import { setupTestTmpdir } from './setup/test-tmpdir-core';

// NOTE: Sets NODE_ENV=test so logger.ts disables the file sink during test runs.
// Bun 1.3.13 on Windows does not set NODE_ENV automatically for bun test.
process.env.NODE_ENV = 'test';

// NOTE: A fixed test key unless the environment already has a valid one. Without
// it any test that encrypts falls through to the OS keyring: locally that is the
// developer's real keychain, and on Linux keyring-guard refuses once a batched
// run holds 1024+ descriptors, so the main-sync PR's changed-tests run failed
// (#2395). Tests of the resolver itself delete ENCRYPTION_KEY first.
if (!/^[0-9a-f]{64}$/i.test(process.env.ENCRYPTION_KEY ?? '')) {
  process.env.ENCRYPTION_KEY = 'a1'.repeat(32);
}

// Windows: scratch files go to ~/.rapitas/tmp so one Defender exclusion covers them.
setupTestTmpdir(process.env, process.platform, homedir());

// NOTE: Spawned children's identity reads share one PowerShell reader instead of
// one powershell.exe per batch (task 1865), only while these real functions are in
// place. Registered here, before any test file can mock child_process.
allowIdentityReader({ spawn, execFile });
// --isolate would otherwise leave one reader per test file running.
afterAll(() => shutdownPersistentReader());
