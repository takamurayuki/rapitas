/**
 * skip-pull-marker.test
 *
 * The one-shot marker that tells dev.js not to pull on the next exit-75
 * restart. It has to land in RAPITAS_DATA_DIR (the directory dev.js hands the
 * backend), and a write that fails has to throw rather than be swallowed.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearSkipPullMarker,
  SKIP_PULL_MARKER_FILE,
  writeSkipPullMarker,
} from './skip-pull-marker';

let dir = '';
const saved = process.env.RAPITAS_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'skip-pull-marker-'));
  process.env.RAPITAS_DATA_DIR = dir;
});

afterEach(() => {
  if (saved === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe('skip-pull marker', () => {
  // dev.js reads the same file name (rapitas-desktop/scripts/dev-stack/backend/skip-pull-marker.cjs).
  test('uses the file name dev.js reads', () => {
    expect(SKIP_PULL_MARKER_FILE).toBe('.restart-skip-pull-once');
  });

  test('writes the request time into the data directory', () => {
    writeSkipPullMarker(1_700_000_000_000);
    expect(readFileSync(join(dir, SKIP_PULL_MARKER_FILE), 'utf8')).toBe('1700000000000');
  });

  test('creates the data directory when it does not exist yet', () => {
    process.env.RAPITAS_DATA_DIR = join(dir, 'nested', 'data');
    writeSkipPullMarker(1);
    expect(existsSync(join(dir, 'nested', 'data', SKIP_PULL_MARKER_FILE))).toBe(true);
  });

  // A silent failure would turn the restart into one that pulls.
  test('throws when the marker cannot be written', () => {
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    process.env.RAPITAS_DATA_DIR = blocker;
    expect(() => writeSkipPullMarker(1)).toThrow();
  });

  test('clear removes the marker and tolerates a missing one', () => {
    writeSkipPullMarker(1);
    clearSkipPullMarker();
    expect(existsSync(join(dir, SKIP_PULL_MARKER_FILE))).toBe(false);
    expect(() => clearSkipPullMarker()).not.toThrow();
  });
});
