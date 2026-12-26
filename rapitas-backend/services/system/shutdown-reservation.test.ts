/**
 * shutdown-reservation.test
 *
 * The reservation is what tells a later caller that the shared shutdown is
 * already on its way during the 300ms before it starts. It must be set the
 * moment scheduleShutdownSequence is called, not when its timer fires.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  getShutdownReservation,
  isShutdownScheduled,
  reserveShutdown,
  resetShutdownReservationForTests,
} from './shutdown-reservation';

afterEach(() => {
  resetShutdownReservationForTests();
});

describe('shutdown reservation', () => {
  test('is clear until something reserves the shutdown', () => {
    expect(isShutdownScheduled()).toBe(false);
    expect(getShutdownReservation()).toBeNull();
  });

  test('is set as soon as a shutdown is reserved', () => {
    reserveShutdown('[shutdown]', 0);
    expect(isShutdownScheduled()).toBe(true);
    expect(getShutdownReservation()).toEqual({ prefix: '[shutdown]', exitCode: 0 });
  });

  // A second schedule still runs (scheduleShutdownSequence does not refuse it);
  // the reservation keeps reporting the one that got there first.
  test('keeps the first reservation when a second one arrives', () => {
    reserveShutdown('[shutdown]', 0);
    reserveShutdown('[restart-only]', 75);
    expect(getShutdownReservation()).toEqual({ prefix: '[shutdown]', exitCode: 0 });
  });
});

// shutdown-sequence.ts pulls in the orchestrator and Prisma, so the wiring is
// pinned on its source: the reservation must be taken before the 300ms timer.
describe('shutdown-sequence.ts', () => {
  test('reserves the shutdown before arming the timer', async () => {
    const source = await Bun.file(join(import.meta.dir, 'shutdown-sequence.ts')).text();
    const body = source.slice(source.indexOf('export function scheduleShutdownSequence'));
    const reserveAt = body.indexOf('reserveShutdown(prefix, exitCode)');
    const timerAt = body.indexOf('setTimeout(');
    expect(reserveAt).toBeGreaterThan(-1);
    expect(reserveAt).toBeLessThan(timerAt);
    expect(source).toMatch(
      /export \{[^}]*isShutdownScheduled[^}]*\} from '\.\/shutdown-reservation'/,
    );
  });
});
