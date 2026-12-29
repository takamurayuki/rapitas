/**
 * guard-incident-staleness.test
 *
 * Age boundary, source check, and fail-open behaviour of retireStaleGuardIncident.
 */
import { describe, expect, mock, test } from 'bun:test';
import { GUARD_INCIDENT_MAX_AGE_DAYS, retireStaleGuardIncident } from './guard-incident-staleness';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-21T00:00:00Z');

function setup(source: string | null, ageMs: number | 'bad', failWrite = false) {
  const markResolved = mock(async () => {
    if (failWrite) throw new Error('locked');
    return true;
  });
  const record = mock((_t: number, _c: number, _r: string) => {});
  const concern = {
    id: 7,
    source,
    createdAt: ageMs === 'bad' ? 'nope' : new Date(NOW - ageMs),
  };
  const run = () => retireStaleGuardIncident(1, concern, { now: () => NOW, markResolved, record });
  return { run, markResolved, record };
}

describe('retireStaleGuardIncident', () => {
  test('the threshold is 7 days', () => {
    expect(GUARD_INCIDENT_MAX_AGE_DAYS).toBe(7);
  });

  test('just under 7 days is kept', async () => {
    const s = setup('guard-incident', 7 * DAY - 1);
    expect(await s.run()).toBe(false);
    expect(s.markResolved).not.toHaveBeenCalled();
  });

  test('exactly 7 days is closed with the day count', async () => {
    const s = setup('guard-incident', 7 * DAY);
    expect(await s.run()).toBe(true);
    expect(s.markResolved).toHaveBeenCalledWith(7);
    expect(s.record).toHaveBeenCalledWith(1, 7, '古い拒否の懸念（登録から 7 日）');
  });

  test('24 days reports 24', async () => {
    const s = setup('guard-incident', 24 * DAY + 5 * 3600_000);
    await s.run();
    expect(s.record.mock.calls[0][2]).toBe('古い拒否の懸念（登録から 24 日）');
  });

  test.each(['manual', 'log_health', 'unknown', null])(
    'source %p is never aged out',
    async (src) => {
      const s = setup(src, 30 * DAY);
      expect(await s.run()).toBe(false);
      expect(s.markResolved).not.toHaveBeenCalled();
    },
  );

  test('unparseable createdAt is kept', async () => {
    expect(await setup('guard-incident', 'bad').run()).toBe(false);
  });

  test('future createdAt is kept', async () => {
    expect(await setup('guard-incident', -DAY).run()).toBe(false);
  });

  test('close failure keeps the concern and records nothing', async () => {
    const s = setup('guard-incident', 10 * DAY, true);
    expect(await s.run()).toBe(false);
    expect(s.record).not.toHaveBeenCalled();
  });

  test('a concern that is no longer open is skipped without a record', async () => {
    const markResolved = mock(async () => false);
    const record = mock((_t: number, _c: number, _r: string) => {});
    const concern = { id: 7, source: 'guard-incident', createdAt: new Date(NOW - 10 * DAY) };
    expect(
      await retireStaleGuardIncident(1, concern, { now: () => NOW, markResolved, record }),
    ).toBe(true);
    expect(record).not.toHaveBeenCalled();
  });
});
