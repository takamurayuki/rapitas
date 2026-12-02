/**
 * kill-spawn-identity.test
 *
 * Task 1575: every process rapitas later kills is started through the entry
 * that records its identity, so the kill can verify the PID. Split out of
 * kill-path-coverage.test.ts (task 1637) to keep it under the size limit.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..', '..', '..', '..', '..');

const PRIORITY_FILE = 'rapitas-backend/services/agents/process-priority.ts';

/**
 * Whether `spawnLowPriorityUntracked` records the spawned child's identity
 * (every low-priority spawn, spawnLowPriority and spawnQuiet go through it).
 *
 * @param src - process-priority.ts source / ソース
 * @returns True when the record call is inside that function / 記録があれば true
 */
function spawnEntryRecordsIdentity(src: string): boolean {
  const start = src.indexOf('export function spawnLowPriorityUntracked(');
  if (start < 0) return false;
  const end = src.indexOf('\nexport function ', start + 1);
  return /recordSpawnIdentity\(child/.test(src.slice(start, end < 0 ? undefined : end));
}

describe('killed processes are started through the identity-recording spawn (task 1575)', () => {
  test('the shared spawn entry records every child’s exact identity right after spawn', () => {
    expect(spawnEntryRecordsIdentity(readFileSync(join(ROOT, PRIORITY_FILE), 'utf8'))).toBe(true);
    // Self-test: removing the record from spawnLowPriorityUntracked turns it red.
    const stripped = readFileSync(join(ROOT, PRIORITY_FILE), 'utf8').replace(
      /recordSpawnIdentity\(child/g,
      'noop(child',
    );
    expect(spawnEntryRecordsIdentity(stripped)).toBe(false);
  });

  test('the processes B3-B9 and Playwright kill are started through that entry', () => {
    // file -> how the killed child is spawned. A direct child_process spawn of
    // these would carry no identity, so their kills could never verify a PID.
    const SPAWNERS: Array<[string, RegExp]> = [
      [
        'rapitas-backend/services/agents/claude-code/claude-execution-runner.ts',
        /spawnLowPriority\(/,
      ],
      ['rapitas-backend/services/agents/codex-cli-agent/process-runner.ts', /spawnLowPriority\(/],
      ['rapitas-backend/services/agents/gemini-cli-agent/process-manager.ts', /spawnLowPriority\(/],
      ['rapitas-backend/services/agents/providers/gemini-cli-runner.ts', /spawnLowPriority\(/],
      ['rapitas-backend/services/agents/verification/quiet-verification.ts', /spawnLowPriority/],
      [
        'rapitas-backend/services/agents/verification/runtime-smoke/playwright-worker-client.ts',
        /spawnLowPriorityUntracked\(/,
      ],
    ];
    for (const [file, call] of SPAWNERS) {
      expect(`${file}: ${call.test(readFileSync(join(ROOT, file), 'utf8'))}`).toBe(`${file}: true`);
    }
    expect(
      readFileSync(
        join(ROOT, 'rapitas-backend/services/agents/verification/verify-command-runner.ts'),
        'utf8',
      ),
    ).toMatch(/spawn = spawnQuiet/);
  });
});
