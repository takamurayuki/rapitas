/**
 * gitleaks-check.heavy-slot.test
 *
 * Task 1805: `gitleaks version` must not queue behind another task's heavy
 * command, while both scans still do, and the verdict stays the same. Uses the
 * real `gitleaksRunner`; only the `gitleaks` process itself is faked.
 *
 * Run this file on its own: bun's mock.module is process-global and this file
 * replaces process-priority.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import * as processPriority from '../../process-priority';
import { makeCatalogRepo, type CatalogRepo } from '../check-catalog/catalog-repo.fixture';
import { acquireHeavyCheckSlot, resetHeavyCheckSlotForTests } from '../heavy-check-slot';

// The fixture and the scans spawn real git, which is slow on Windows.
setDefaultTimeout(120_000);

// Captured before mock.module, which rewrites the live module bindings.
const actual = { ...processPriority };

let version = '';
let leaks = false;
let started: string[] = [];

function fakeGitleaks(args: string[]): ChildProcess {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  started.push(args[0]!);
  setTimeout(() => {
    if (args[0] === 'version') {
      (child.stdout as EventEmitter).emit('data', Buffer.from(`${version}\n`));
      child.emit('close', 0);
      return;
    }
    const findings = leaks ? [{ RuleID: 'generic-api-key', File: 'src/a.ts', StartLine: 1 }] : [];
    writeFileSync(args[args.indexOf('--report-path') + 1]!, JSON.stringify(findings));
    child.emit('close', leaks ? 2 : 0);
  }, 5);
  return child as unknown as ChildProcess;
}

mock.module('../../process-priority', () => ({
  ...actual,
  spawnLowPriority: (
    file: string,
    args: string[],
    options: SpawnOptions,
    flag?: processPriority.PriorityFlag,
  ) =>
    file === 'gitleaks' ? fakeGitleaks(args) : actual.spawnLowPriority(file, args, options, flag),
}));

const { gitleaksCheck, gitleaksRunner, GITLEAKS_VERSION } = await import('./gitleaks-check');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolves to 'blocked' when `promise` is still pending after `ms`. */
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, wait(ms).then(() => 'blocked' as const)]);

let repo: CatalogRepo;
let release: (() => void) | null = null;

beforeEach(() => {
  delete process.env.RAPITAS_VERIFY_HEAVY_CONCURRENCY;
  resetHeavyCheckSlotForTests();
  version = GITLEAKS_VERSION;
  leaks = false;
  started = [];
  repo = makeCatalogRepo(
    { '.github/workflows/gitleaks.yml': 'name: Gitleaks\n' },
    { withScripts: false },
  );
  repo.git('checkout', '-q', '-b', 'feature');
  // One uncommitted file: a commit-range scan (`git`) and a `dir` scan both run.
  repo.write('src/a.ts', 'export const a = 1;\n');
});

afterEach(async () => {
  release?.();
  release = null;
  // Let a command still queued by a failed case finish before the next one.
  await wait(100);
  repo.cleanup();
});

afterAll(() => {
  resetHeavyCheckSlotForTests();
  mock.restore();
});

describe('gitleaks and the heavy slot (task 1805)', () => {
  test('`version` completes while another task holds the slot', async () => {
    release = await acquireHeavyCheckSlot('tsc of another task');
    const res = await within(gitleaksRunner.run(['version'], repo.dir), 500);
    expect(res).toMatchObject({ code: 0, stdout: `${GITLEAKS_VERSION}\n` });
  });

  test('another version is "not executed" without waiting for the slot', async () => {
    version = '8.18.0';
    release = await acquireHeavyCheckSlot('tsc of another task');
    // No real git on this path; the red-state run on the base waits out this whole limit.
    const check = await within(gitleaksCheck(repo.dir), 3_000);
    expect(check).toMatchObject({ ran: false, ok: true, notExecuted: true });
    expect(started).toEqual(['version']);
  });

  for (const found of [true, false]) {
    test(`the scan waits for the slot, then ${found ? 'fails on a finding' : 'passes'}`, async () => {
      leaks = found;
      release = await acquireHeavyCheckSlot('tsc of another task');
      const check = gitleaksCheck(repo.dir);
      expect(await within(check, 1_500)).toBe('blocked');
      expect(started.filter((command) => command !== 'version')).toEqual([]);
      release();
      expect(await check).toMatchObject({
        name: 'gitleaks',
        ran: true,
        ok: !found,
        errorCount: found ? 2 : 0,
      });
      expect(started).toEqual(['version', 'git', 'dir']);
    });
  }
});
