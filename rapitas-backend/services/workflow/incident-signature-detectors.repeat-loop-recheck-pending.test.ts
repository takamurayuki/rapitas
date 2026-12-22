/**
 * incident-signature-detectors.repeat-loop-recheck-pending.test
 *
 * Task 2206: the durable parallel-recheck mark is written by several paths (companion mark,
 * parked-selection release) and is a marker, not a failure record, so it must never be
 * reported as a repeat loop. Real loops of neighbouring causes must still be reported.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectRepeatLoop, type RepeatLoopTransition } from './incident-signature-detectors';

const MARK = 'parallel_recheck_pending';
const NOW = Date.parse('2026-12-22T07:02:34.712Z');
const WINDOW = 60 * 60 * 1000;

const mk = (
  ms: number,
  cause: string,
  extra: Partial<RepeatLoopTransition> = {},
): RepeatLoopTransition => ({ cause, createdAtMs: ms, actor: 'system', ...extra });

const marks = (n: number, extra: Partial<RepeatLoopTransition> = {}) =>
  Array.from({ length: n }, (_, i) => mk(NOW - 60_000 * (i + 1), MARK, extra));

const detect = (transitions: RepeatLoopTransition[], taskStatus = 'plan_approved') =>
  detectRepeatLoop({ transitions, nowMs: NOW, taskStatus, windowMs: WINDOW });

describe('detectRepeatLoop — parallel_recheck_pending marks (task 2206)', () => {
  it('returns null for empty transitions', () => {
    expect(detect([])).toBeNull();
  });

  it('ignores three parallel_recheck_pending marks', () => {
    expect(detect(marks(3))).toBeNull();
  });

  it('ignores ten parallel_recheck_pending marks', () => {
    expect(detect(marks(10))).toBeNull();
  });

  it('ignores two marks written 11ms apart plus one earlier mark', () => {
    const base = NOW - 30 * 60_000;
    expect(detect([mk(base, MARK), mk(base + 11, MARK), mk(NOW - 50 * 60_000, MARK)])).toBeNull();
  });

  it('still detects theme_slot_parked next to marks', () => {
    const parked = [1, 2, 3].map((i) => mk(NOW - 1000 * i, 'theme_slot_parked'));
    expect(detect([...marks(3), ...parked])).toEqual({
      cause: 'theme_slot_parked',
      count: 3,
      via: 'general',
    });
  });

  it('still detects parallel_recheck_held next to marks', () => {
    const held = [1, 2, 3].map((i) => mk(NOW - 1000 * i, 'parallel_recheck_held'));
    expect(detect([...marks(3), ...held])).toEqual({
      cause: 'parallel_recheck_held',
      count: 3,
      via: 'general',
    });
  });

  it('ignores invariant-flagged marks', () => {
    expect(detect(marks(2, { invariantViolation: true }))).toBeNull();
  });

  it('ignores marks at the window boundary', () => {
    const edge = [0, 1, 2].map((i) => mk(NOW - WINDOW + i, MARK));
    expect(detect(edge)).toBeNull();
  });

  it('terminal status still short-circuits', () => {
    expect(detect(marks(3), 'completed')).toBeNull();
  });

  it('mirrors the cause written by recheck-state', () => {
    // Read as text: importing recheck-state would pull prisma into this DB-independent test.
    const src = readFileSync(
      join(import.meta.dir, 'auto-run/parallel/recheck/recheck-state.ts'),
      'utf8',
    );
    expect(src).toContain(`RECHECK_PENDING_CAUSE = '${MARK}'`);
  });
});
