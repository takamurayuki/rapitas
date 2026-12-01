/**
 * parked-mark.test
 *
 * Task 1600: a task held before its implementer gives its theme slot back and
 * its queue item carries a `{"parked":…}` mark in `result`. These tests pin the
 * mark format and, for each kind, when the wait still holds and when it ended.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildParkResult,
  isParkStillHeld,
  isParkedResult,
  parseParkResult,
  type ParkMark,
} from '../parked-mark';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const mark = (over: Partial<ParkMark>): ParkMark => ({
  kind: 'recheck',
  peerTaskIds: [],
  peerPrNumbers: [],
  files: [],
  since: '2026-11-28T11:50:00.000Z',
  until: null,
  reason: 'test',
  ...over,
});

describe('parked mark format', () => {
  test('round-trips and is recognised by its prefix', () => {
    const m = mark({ peerTaskIds: [7], files: ['a/b.ts'] });
    const raw = buildParkResult(m);
    expect(raw.startsWith('{"parked":')).toBe(true);
    expect(isParkedResult(raw)).toBe(true);
    expect(parseParkResult(raw)).toEqual(m);
  });

  test('null, completion summaries, repair receipts and junk are not parked', () => {
    expect(isParkedResult(null)).toBe(false);
    expect(isParkedResult(undefined)).toBe(false);
    expect(isParkedResult('')).toBe(false);
    expect(isParkedResult('{"completedAt":"x"}')).toBe(false);
    expect(isParkedResult('{"repairResume":{}}')).toBe(false);
    expect(parseParkResult('{"parked":')).toBeNull();
    expect(parseParkResult('{"parked":{"kind":"bogus"}}')).toBeNull();
  });
});

describe('isParkStillHeld', () => {
  test('recheck: held while a peer is still active, ended when none is', () => {
    const m = mark({ kind: 'recheck', peerTaskIds: [7, 8] });
    expect(isParkStillHeld(m, { now: NOW, activePeerTaskIds: new Set([8]) })).toBe(true);
    expect(isParkStillHeld(m, { now: NOW, activePeerTaskIds: new Set([99]) })).toBe(false);
    expect(isParkStillHeld(m, { now: NOW, activePeerTaskIds: new Set() })).toBe(false);
  });

  test('recheck: an unreadable peer set keeps it held', () => {
    expect(isParkStillHeld(mark({ peerTaskIds: [7] }), { now: NOW })).toBe(true);
  });

  test('overlap: held while a PR is open and before until; ended on merge or after until', () => {
    const m = mark({
      kind: 'overlap',
      peerPrNumbers: [41, 42],
      until: '2026-11-28T12:20:00.000Z',
    });
    expect(isParkStillHeld(m, { now: NOW, openPrNumbers: new Set([42]) })).toBe(true);
    expect(isParkStillHeld(m, { now: NOW, openPrNumbers: new Set() })).toBe(false);
    const late = new Date('2026-11-28T12:20:00.000Z');
    expect(isParkStillHeld(m, { now: late, openPrNumbers: new Set([42]) })).toBe(false);
    expect(isParkStillHeld(m, { now: NOW })).toBe(true);
  });

  test('dependency: held while a prerequisite is open', () => {
    const m = mark({ kind: 'dependency', peerTaskIds: [3] });
    expect(isParkStillHeld(m, { now: NOW, openPrerequisiteCount: 1 })).toBe(true);
    expect(isParkStillHeld(m, { now: NOW, openPrerequisiteCount: 0 })).toBe(false);
    expect(isParkStillHeld(m, { now: NOW })).toBe(true);
  });

  test('operator: held until `until`, then ended', () => {
    const m = mark({ kind: 'operator', until: '2026-11-28T12:30:00.000Z' });
    expect(isParkStillHeld(m, { now: NOW })).toBe(true);
    expect(isParkStillHeld(m, { now: new Date('2026-11-28T12:30:00.000Z') })).toBe(false);
  });
});
