/**
 * bunfig coverage reporter test
 *
 * Pins that the backend's coverage writes lcov only. With the text table on,
 * bun 1.3.13 writes the ~64KB table to stderr before it finalises lcov.info;
 * when that write fails it returns early (test_command.zig:1292-1318), the
 * process still exits 0 or "WriteFailed", and lcov.info is missing — the CI
 * gate then fails every PR (2026-12-02/03, PRs #1825 #1884 #1886 #1888, task 1727).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const BUNFIG = join(import.meta.dir, '..', 'bunfig.toml');

/** Read `coverageReporter = [...]` from bunfig.toml without a TOML parser. */
function coverageReporters(text: string): string[] | null {
  const m = /^\s*coverageReporter\s*=\s*\[([^\]]*)\]/m.exec(text);
  if (!m) return null;
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

describe('bunfig.toml coverage reporters', () => {
  test('write lcov, which the coverage floor reads', () => {
    expect(coverageReporters(readFileSync(BUNFIG, 'utf8'))).toContain('lcov');
  });

  test('do not print the text table, whose failed write drops lcov.info', () => {
    expect(coverageReporters(readFileSync(BUNFIG, 'utf8'))).not.toContain('text');
  });

  test('the reader finds the setting (a missing line must not pass silently)', () => {
    expect(coverageReporters('[test]\ncoverageReporter = ["lcov"]\n')).toEqual(['lcov']);
    expect(coverageReporters('[test]\n')).toBeNull();
  });
});
