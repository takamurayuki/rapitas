/**
 * coverage-floor.test.ts
 *
 * Unit tests for the ADR-0002 Phase B coverage floor: lcov aggregation,
 * floor comparison (including the empty-report-must-fail rule), and
 * enforceCoverageFloor's missing-lcov hard failure, plus the diagnostics
 * (test-process cwd record, coverage dir listing) printed when lcov is missing.
 */

import * as fs from 'fs';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { recordTestCwd } from '../tests/setup/global-state-guard';
import type { TestSuiteGate } from './ci-gates';
import {
  TEST_CWD_RECORD_ENV,
  checkCoverageFloor,
  enforceCoverageFloor,
  parseLcovTotals,
  prepareTestCwdRecord,
  readTestCwdRecords,
  writeTestCwdRecord,
} from './coverage-floor';

const SAMPLE_LCOV = [
  'TN:',
  'SF:services/a.ts',
  'FNF:4',
  'FNH:2',
  'DA:1,1',
  'LF:10',
  'LH:8',
  'end_of_record',
  'TN:',
  'SF:services/b.ts',
  'FNF:6',
  'FNH:3',
  'LF:30',
  'LH:12',
  'end_of_record',
  '',
].join('\n');

describe('parseLcovTotals', () => {
  it('sums LF/LH/FNF/FNH across all file records', () => {
    expect(parseLcovTotals(SAMPLE_LCOV)).toEqual({
      linesFound: 40,
      linesHit: 20,
      functionsFound: 10,
      functionsHit: 5,
    });
  });

  it('returns zero totals for an empty report', () => {
    expect(parseLcovTotals('')).toEqual({
      linesFound: 0,
      linesHit: 0,
      functionsFound: 0,
      functionsHit: 0,
    });
  });

  it('ignores malformed counter values instead of producing NaN', () => {
    const totals = parseLcovTotals('LF:abc\nLH:5\nFNF:2\nFNH:1\n');
    expect(totals.linesFound).toBe(0);
    expect(totals.linesHit).toBe(5);
  });
});

describe('checkCoverageFloor', () => {
  const totals = { linesFound: 40, linesHit: 20, functionsFound: 10, functionsHit: 5 };

  it('passes when both percentages meet the floor', () => {
    const result = checkCoverageFloor(totals, { linesPct: 50, functionsPct: 50 });
    expect(result).toEqual({ ok: true, linesPct: 50, functionsPct: 50 });
  });

  it('fails when lines are below the floor', () => {
    expect(checkCoverageFloor(totals, { linesPct: 51, functionsPct: 40 }).ok).toBe(false);
  });

  it('fails when functions are below the floor', () => {
    expect(checkCoverageFloor(totals, { linesPct: 40, functionsPct: 51 }).ok).toBe(false);
  });

  it('an empty report fails a positive floor (coverage never ran)', () => {
    const empty = { linesFound: 0, linesHit: 0, functionsFound: 0, functionsHit: 0 };
    expect(checkCoverageFloor(empty, { linesPct: 1, functionsPct: 1 }).ok).toBe(false);
  });
});

describe('enforceCoverageFloor', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  function gateWithFloor(floor?: TestSuiteGate['coverageFloor']): TestSuiteGate {
    return {
      kind: 'test-suite',
      id: 'floor-test',
      description: 'test gate',
      manifest: 'unused.txt',
      coverageFloor: floor,
    };
  }

  function tempBackendDir(lcovText?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-floor-'));
    tempDirs.push(dir);
    if (lcovText !== undefined) {
      mkdirSync(join(dir, 'coverage'), { recursive: true });
      writeFileSync(join(dir, 'coverage', 'lcov.info'), lcovText);
    }
    return dir;
  }

  it('returns 0 when no floor is configured', () => {
    expect(enforceCoverageFloor(gateWithFloor(undefined), tempBackendDir())).toBe(0);
  });

  it('returns 1 when lcov.info is missing (broken measurement must not false-green)', () => {
    const gate = gateWithFloor({ linesPct: 1, functionsPct: 1 });
    expect(enforceCoverageFloor(gate, tempBackendDir())).toBe(1);
  });

  it('returns 0 when the report meets the floor', () => {
    const gate = gateWithFloor({ linesPct: 45, functionsPct: 45 });
    expect(enforceCoverageFloor(gate, tempBackendDir(SAMPLE_LCOV))).toBe(0);
  });

  it('returns 1 when the report is below the floor', () => {
    const gate = gateWithFloor({ linesPct: 90, functionsPct: 90 });
    expect(enforceCoverageFloor(gate, tempBackendDir(SAMPLE_LCOV))).toBe(1);
  });
});

describe('enforceCoverageFloor missing-lcov diagnostics', () => {
  const tempDirs: string[] = [];
  const gate: TestSuiteGate = {
    kind: 'test-suite',
    id: 'floor-test',
    description: 'test gate',
    manifest: 'unused.txt',
    coverageFloor: { linesPct: 1, functionsPct: 1 },
  };

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  /** Runs enforceCoverageFloor with console.error captured; returns code + joined log. */
  function runCaptured(
    backendDir: string,
    cwdRecord?: { dir: string; pid?: number },
  ): { code: number; log: string } {
    const lines: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    try {
      const code = enforceCoverageFloor(gate, backendDir, cwdRecord);
      return { code, log: lines.join('\n') };
    } finally {
      spy.mockRestore();
    }
  }

  it('reports an absent coverage dir and returns 1', () => {
    const backend = tempDir('cf-absent-');
    const { code, log } = runCaptured(backend);
    expect(code).toBe(1);
    expect(log).toContain(`coverage dir: absent (${join(backend, 'coverage')})`);
    expect(log).toContain('test process cwd: unknown');
  });

  it('reports an empty coverage dir with 0 entries', () => {
    const backend = tempDir('cf-empty-');
    mkdirSync(join(backend, 'coverage'));
    const { code, log } = runCaptured(backend);
    expect(code).toBe(1);
    expect(log).toContain('coverage dir: present');
    expect(log).toContain('0 entries');
  });

  it('lists every entry when only tmp files are present', () => {
    const backend = tempDir('cf-tmp-');
    mkdirSync(join(backend, 'coverage'));
    writeFileSync(join(backend, 'coverage', 'lcov.info.tmp-123'), 'partial');
    writeFileSync(join(backend, 'coverage', 'other.tmp'), '');
    const { code, log } = runCaptured(backend);
    expect(code).toBe(1);
    expect(log).toContain('2 entries');
    expect(log).toMatch(/lcov\.info\.tmp-123 size=7 mtime=\d{4}-/);
    expect(log).toMatch(/other\.tmp size=0 mtime=/);
  });

  it('prints the recorded test cwd and whether lcov landed under it', () => {
    const backend = tempDir('cf-rec-');
    const moved = tempDir('cf-moved-');
    mkdirSync(join(moved, 'coverage'));
    writeFileSync(join(moved, 'coverage', 'lcov.info'), 'TN:\n');
    const recordDir = tempDir('cf-recdir-');
    writeTestCwdRecord(recordDir, {
      pid: 4242,
      cwd: moved,
      source: 'exit',
      recordedAt: '2026-12-03T00:00:00.000Z',
    });
    const { code, log } = runCaptured(backend, { dir: recordDir, pid: 4242 });
    expect(code).toBe(1);
    expect(log).toContain('test process cwd (pid 4242, source exit');
    expect(log).toContain(moved);
    expect(log).toContain(`lcov under test cwd ${join(moved, 'coverage', 'lcov.info')}: present`);
  });

  it('falls back to every record when the child pid has none', () => {
    const backend = tempDir('cf-other-');
    const recordDir = tempDir('cf-recdir-');
    writeTestCwdRecord(recordDir, {
      pid: 777,
      cwd: backend,
      source: 'afterEach',
      recordedAt: '2026-12-03T00:00:00.000Z',
    });
    const { code, log } = runCaptured(backend, { dir: recordDir, pid: 1 });
    expect(code).toBe(1);
    expect(log).toContain('no record for pid 1');
    expect(log).toContain('test process cwd (pid 777, source afterEach');
    // Same as backendDir, so there is no separate lcov probe for it.
    expect(log).not.toContain('lcov under test cwd');
  });

  it('says unknown when the record dir has no records', () => {
    const backend = tempDir('cf-none-');
    const recordDir = tempDir('cf-recdir-');
    const { code, log } = runCaptured(backend, { dir: recordDir, pid: 5 });
    expect(code).toBe(1);
    expect(log).toContain(`test process cwd: unknown (no record in ${recordDir})`);
  });

  it('reports a broken record and keeps going', () => {
    const backend = tempDir('cf-broken-');
    const recordDir = tempDir('cf-recdir-');
    writeFileSync(join(recordDir, '99.json'), '{"pid": 99, "cwd"');
    const { code, log } = runCaptured(backend, { dir: recordDir, pid: 99 });
    expect(code).toBe(1);
    expect(log).toContain('99.json: unreadable');
    expect(log).toContain('coverage dir: absent');
  });

  it('survives a record dir that no longer exists', () => {
    const backend = tempDir('cf-gone-');
    const { code, log } = runCaptured(backend, { dir: join(backend, 'missing-dir'), pid: 3 });
    expect(code).toBe(1);
    expect(log).toContain('test process cwd: unknown');
  });
});

describe('test cwd record helpers', () => {
  it('prepareTestCwdRecord creates a dir, exposes it via env, and cleans up idempotently', () => {
    const prepared = prepareTestCwdRecord();
    expect(prepared.dir).not.toBeNull();
    const dir = prepared.dir as string;
    expect(existsSync(dir)).toBe(true);
    expect(prepared.env[TEST_CWD_RECORD_ENV]).toBe(dir);
    prepared.cleanup();
    expect(existsSync(dir)).toBe(false);
    expect(() => prepared.cleanup()).not.toThrow();
  });

  it('writeTestCwdRecord swallows a missing target dir', () => {
    const parent = mkdtempSync(join(tmpdir(), 'cf-missing-'));
    try {
      const missing = join(parent, 'no-such-dir-for-record', 'nested');
      expect(() =>
        writeTestCwdRecord(missing, { pid: 1, cwd: 'x', source: 'exit', recordedAt: 'now' }),
      ).not.toThrow();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('writeTestCwdRecord writes the record owner-only (0600)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-mode-'));
    // Windows ignores file modes, so assert the argument rather than the file's permissions.
    const spy = spyOn(fs, 'writeFileSync');
    try {
      writeTestCwdRecord(dir, { pid: 21, cwd: '/a', source: 'exit', recordedAt: 't' });
      expect(spy.mock.calls.map((call) => call[2])).toEqual([{ mode: 0o600 }]);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recordTestCwd (preload entry) writes its record owner-only (0600)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-entry-'));
    const originalEnv = process.env[TEST_CWD_RECORD_ENV];
    process.env[TEST_CWD_RECORD_ENV] = dir;
    const spy = spyOn(fs, 'writeFileSync');
    try {
      expect(recordTestCwd('exit', null)).toBe(process.cwd());
      expect(spy.mock.calls.map((call) => [call[0], call[2]])).toEqual([
        [join(dir, `${process.pid}.json`), { mode: 0o600 }],
      ]);
    } finally {
      spy.mockRestore();
      if (originalEnv === undefined) delete process.env[TEST_CWD_RECORD_ENV];
      else process.env[TEST_CWD_RECORD_ENV] = originalEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writeTestCwdRecord overwrites the record of the same pid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-overwrite-'));
    try {
      const first = { pid: 33, cwd: '/a', source: 'afterEach' as const, recordedAt: 't1' };
      const second = { pid: 33, cwd: '/b', source: 'exit' as const, recordedAt: 't2' };
      writeTestCwdRecord(dir, first);
      writeTestCwdRecord(dir, second);
      expect(readTestCwdRecords(dir)).toEqual([{ file: '33.json', record: second }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readTestCwdRecords round-trips a written record and ignores non-json files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-roundtrip-'));
    try {
      const record = { pid: 12, cwd: '/a', source: 'afterEach' as const, recordedAt: 't' };
      writeTestCwdRecord(dir, record);
      writeFileSync(join(dir, 'notes.txt'), 'x');
      expect(readTestCwdRecords(dir)).toEqual([{ file: '12.json', record }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
