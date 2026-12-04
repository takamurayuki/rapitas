/**
 * process-reap/boot-cutoff.test
 *
 * Boundary values of "was this process started since the backend booted?"
 * (task 1760). Pure: no process or file is read.
 */
import { describe, test, expect } from 'bun:test';
import { msToTicks } from '../../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessIdentity } from '../process-kill/verified-kill';
import { BACKEND_BOOT_MS, startedSinceBoot } from './boot-cutoff';

// Non-zero milliseconds so the POSIX second truncation is observable.
const BOOT = Date.UTC(2026, 11, 4, 1, 15, 0, 500);
const identity = (ms: number): ProcessIdentity => ({
  pid: 1,
  birth: msToTicks(ms),
  exe: 'bun.exe',
  spec: 'pid-file',
});
const at = (ms: number) => ({ startedAt: new Date(ms).toISOString() });

describe('startedSinceBoot', () => {
  test.each([
    ['1 ms before boot', BOOT - 1, false],
    ['at boot', BOOT, true],
    ['after boot', BOOT + 1, true],
  ])('birth %s', (_name, birthMs, expected) => {
    // startedAt points the other way to show that the birth alone decides.
    const info = at(expected ? BOOT - 60_000 : BOOT + 60_000);
    expect(startedSinceBoot(info, identity(birthMs), BOOT, 'win32')).toBe(expected);
  });

  test.each([
    ['at boot', new Date(BOOT).toISOString(), true],
    ['before boot', new Date(BOOT - 1).toISOString(), false],
    ['empty', '', false],
    ['not a date', 'not a date', false],
  ])('without an identity, startedAt %s', (_name, startedAt, expected) => {
    expect(startedSinceBoot({ startedAt }, null, BOOT, 'win32')).toBe(expected);
  });

  test('POSIX births are second-resolution, so the boot second counts as since boot', () => {
    const truncated = identity(Math.floor(BOOT / 1000) * 1000);
    expect(startedSinceBoot(at(BOOT), truncated, BOOT, 'linux')).toBe(true);
    expect(startedSinceBoot(at(BOOT), truncated, BOOT, 'win32')).toBe(false);
  });

  test('the boot time is this process’s own start', () => {
    expect(BACKEND_BOOT_MS).toBeLessThanOrEqual(Date.now());
    expect(Math.abs(BACKEND_BOOT_MS - (Date.now() - process.uptime() * 1000))).toBeLessThan(1000);
  });
});
