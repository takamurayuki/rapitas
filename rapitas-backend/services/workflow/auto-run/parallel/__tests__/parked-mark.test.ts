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
  buildUnparkedResult,
  carriedResultKeys,
  isParkStillHeld,
  isParkableResult,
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

describe('state kept beside the mark', () => {
  const boundary = '{"ciRepairBoundaryPhase":"plan_approved"}';

  test('carried state keeps `parked` first and comes back on unpark', () => {
    const m = mark({ peerTaskIds: [7] });
    const raw = buildParkResult(m, carriedResultKeys(boundary));
    expect(isParkedResult(raw)).toBe(true);
    expect(parseParkResult(raw)).toEqual(m);
    expect(carriedResultKeys(raw)).toEqual({ ciRepairBoundaryPhase: 'plan_approved' });
    expect(buildUnparkedResult(raw)).toBe(boundary);
    expect(buildUnparkedResult(buildParkResult(m))).toBeNull();
  });

  test('a `parked` key in the carried state never replaces the new mark', () => {
    const m = mark({ peerTaskIds: [7] });
    const raw = buildParkResult(m, { ciRepairBoundaryPhase: 'x', parked: { kind: 'old' } });
    expect(parseParkResult(raw)).toEqual(m);
  });

  test('unreadable values carry nothing', () => {
    for (const value of [null, undefined, '', '{', '[1]', '1', 'null', '{}']) {
      expect(carriedResultKeys(value)).toEqual({});
    }
  });

  test('only null, the mark and the acquisition value may be parked over', () => {
    expect(isParkableResult(null)).toBe(true);
    expect(isParkableResult(boundary)).toBe(true);
    expect(isParkableResult(buildParkResult(mark({})))).toBe(true);
    expect(isParkableResult(buildParkResult(mark({}), carriedResultKeys(boundary)))).toBe(true);
    for (const value of [
      '',
      '{',
      '[]',
      '{}',
      '{"ciRepairBoundaryPhase":"x","ciRepairAdmission":{}}',
      '{"ciRepairBoundaryPhase":"x","ciRepairYield":{}}',
      '{"ciRepairContinuation":{}}',
      '{"completedAt":"x"}',
    ]) {
      expect(isParkableResult(value)).toBe(false);
    }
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

describe('approval (task 1736): a plan waiting for a human gives its slot back', () => {
  const approval = mark({ kind: 'approval', reason: 'plan awaiting human approval' });

  test('round-trips through the stored result', () => {
    expect(parseParkResult(buildParkResult(approval))).toEqual(approval);
  });

  test.each([
    ['plan_created', true],
    [undefined, true],
    ['plan_approved', false],
    ['research_done', false],
    ['awaiting_question', false],
    [null, false],
  ] as const)('workflowStatus %p → held %p', (workflowStatus, held) => {
    expect(isParkStillHeld(approval, { now: NOW, workflowStatus })).toBe(held);
  });

  test('has no expiry: a plan_created task waits however long it takes', () => {
    const far = new Date('2027-11-28T12:00:00.000Z');
    expect(isParkStillHeld(approval, { now: far, workflowStatus: 'plan_created' })).toBe(true);
  });
});

describe('decision (task 1595): a selected task waiting on a human gives its slot back', () => {
  const decision = mark({ kind: 'decision', reason: 'waiting on a human decision' });

  test('round-trips through the stored result', () => {
    expect(parseParkResult(buildParkResult(decision))).toEqual(decision);
  });

  test.each([
    [true, true],
    [undefined, true],
    [false, false],
  ] as const)('decisionPending %p → held %p', (decisionPending, held) => {
    expect(isParkStillHeld(decision, { now: NOW, decisionPending })).toBe(held);
  });
});

describe('isParkableResult — CI repair state (task 1785)', () => {
  test.each(['ciRepairAdmission', 'ciRepairYield', 'ciRepairContinuation'])(
    '%s may stay beside a dependency, recheck or overlap mark only',
    (key) => {
      const stored = JSON.stringify({ [key]: {}, ciRepairBoundaryPhase: 'plan_approved' });
      for (const kind of ['dependency', 'recheck', 'overlap'] as const) {
        expect(isParkableResult(stored, kind)).toBe(true);
      }
      expect(isParkableResult(stored)).toBe(false);
      for (const kind of ['approval', 'decision', 'operator'] as const) {
        expect(isParkableResult(stored, kind)).toBe(false);
      }
    },
  );

  test.each([
    ['ciRepairAdmission', true],
    ['ciRepairContinuation', true],
    ['ciRepairYield', false],
  ])('%s: slotReturned stamped %p when parked', (key, stamped) => {
    const raw = buildParkResult(mark({}), { [key]: { transitionId: 1 } });
    expect(JSON.parse(raw)[key]).toEqual(
      stamped ? { transitionId: 1, slotReturned: true } : { transitionId: 1 },
    );
  });

  test('other keys and unreadable values stay unparkable even for a dependency', () => {
    expect(isParkableResult(JSON.stringify({ repairResume: {} }), 'dependency')).toBe(false);
    expect(isParkableResult('not json', 'dependency')).toBe(false);
    expect(isParkableResult('{}', 'dependency')).toBe(false);
    expect(isParkableResult(null, 'dependency')).toBe(true);
  });
});
