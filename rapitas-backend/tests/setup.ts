/**
 * Test preload
 *
 * Process-wide settings every `bun test` run needs before any test file loads.
 */
import { homedir } from 'node:os';
import { setupTestTmpdir } from './setup/test-tmpdir-core';

// NOTE: Sets NODE_ENV=test so logger.ts disables the file sink during test runs.
// Bun 1.3.13 on Windows does not set NODE_ENV automatically for bun test.
process.env.NODE_ENV = 'test';

// Windows: scratch files go to ~/.rapitas/tmp so one Defender exclusion covers them.
setupTestTmpdir(process.env, process.platform, homedir());
