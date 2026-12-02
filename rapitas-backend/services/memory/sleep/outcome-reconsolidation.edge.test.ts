/**
 * outcome-reconsolidation edge-case テスト
 *
 * Completion before the use, worker usage covering earlier bounces, the
 * confidence ceiling, other features' source types, the miss-streak move to
 * dormant (and its refusal for archived / merged entries), and the order in
 * which units are processed under a per-night cap.
 */
import { describe, expect, test } from 'bun:test';
import { at, setup } from './outcome-fixture.test-support';
import { isUnchangedOutcomeText } from './sleep-config';

describe('runOutcomeReconsolidation (edge cases)', () => {
  test('(h) a task already done when ラピ recalled is undetermined', async () => {
    const s = setup();
    s.entry(8);
    s.task(80, 'done', at('2026-11-28T12:00:00Z'));
    s.rapiUse(80, 8, at('2026-11-29T09:00:00Z'), 'single');
    const res = await s.run();
    expect(res.undetermined).toBe(1);
    expect(s.rows(8)).toHaveLength(0);
  });

  test('(i) a worker use counts bounces from before the usage row was written', async () => {
    const s = setup();
    s.entry(9);
    s.task(90);
    s.bounce(90, at('2026-11-25T11:00:00Z'));
    s.workerUse(90, 9, true, at('2026-11-29T10:00:00Z'));
    await s.run();
    expect(s.conf(9)).toBeCloseTo(0.75, 5);
    // The daily report must count the writer's own changed row as a move.
    expect(isUnchangedOutcomeText(String(s.rows(9)[0].predictionError))).toBe(false);
  });

  test('(j) confidence at the 1.0 ceiling is recorded as unchanged', async () => {
    const s = setup();
    s.entry(11, { confidence: 1 });
    s.task(110, 'done', at('2026-11-29T12:00:00Z'));
    s.workerUse(110, 11);
    await s.run();
    expect(s.conf(11)).toBe(1);
    const r = s.rows(11);
    expect(r).toHaveLength(1);
    expect(String(r[0].predictionError)).toContain('上限のため変化なし');
    // The daily report tells this row apart by the writer's real text (task 1653).
    expect(isUnchangedOutcomeText(String(r[0].predictionError))).toBe(true);
  });

  test('(k) hypothesis / concern source types are never reweighed', async () => {
    const s = setup();
    s.entry(12, { sourceType: 'hypothesis' });
    s.entry(13, { sourceType: 'concern' });
    s.task(120, 'done', at('2026-11-29T12:00:00Z'));
    s.workerUse(120, 12);
    s.workerUse(120, 13);
    await s.run();
    expect(s.conf(12)).toBeCloseTo(0.8, 5);
    expect(s.conf(13)).toBeCloseTo(0.8, 5);
    expect(s.t.knowledgeReconsolidation.rows).toHaveLength(0);
  });

  test('(l) misses in three different tasks send an active entry to dormant', async () => {
    const s = setup();
    s.entry(14);
    for (const id of [141, 142, 143]) {
      s.task(id);
      s.workerUse(id, 14);
      s.bounce(id, at('2026-11-29T11:00:00Z'));
    }
    const res = await s.run();
    expect(res.toDormant).toBe(1);
    const e = s.t.knowledgeEntry.rows.find((r) => r.id === 14);
    expect(e?.forgettingStage).toBe('dormant');
    expect(e?.decayScore as number).toBeLessThanOrEqual(0.49);
    expect(
      s.rows(14).filter((r) => String(r.triggerSource).startsWith('sleep:miss-streak:k14:')),
    ).toHaveLength(1);
    const again = await s.run();
    expect(again.toDormant).toBe(0);
  });

  test('(m) archived and merged entries keep their stage on a miss streak', async () => {
    const s = setup();
    s.entry(15, { forgettingStage: 'archived', decayScore: 0.05 });
    s.entry(16, {
      forgettingStage: 'archived',
      validationStatus: 'rejected',
      validationMethod: 'merged_into:99',
    });
    for (const id of [151, 152, 153]) {
      s.task(id);
      s.workerUse(id, 15);
      s.workerUse(id, 16);
      s.bounce(id, at('2026-11-29T11:00:00Z'));
    }
    const res = await s.run();
    expect(res.toDormant).toBe(0);
    expect(s.t.knowledgeEntry.rows.find((r) => r.id === 15)?.forgettingStage).toBe('archived');
    expect(s.conf(15)).toBeLessThan(0.8);
    const merged = s.t.knowledgeEntry.rows.find((r) => r.id === 16);
    expect(merged?.forgettingStage).toBe('archived');
    expect(merged?.confidence).toBeCloseTo(0.8, 5);
  });

  test('(n) under a cap, unprocessed units go first, oldest first, the rest deferred', async () => {
    const s = setup();
    s.entry(17);
    // Already applied (bounced, can still worsen) and oldest use.
    s.task(170);
    s.workerUse(170, 17, true, at('2026-11-20T10:00:00Z'));
    s.bounce(170, at('2026-11-20T11:00:00Z'));
    await s.run();
    for (const [id, day] of [
      [171, '2026-11-23'],
      [172, '2026-11-22'],
      [173, '2026-11-24'],
    ] as const) {
      s.task(id, 'done', at(`${day}T12:00:00Z`));
      s.workerUse(id, 17, true, at(`${day}T10:00:00Z`));
    }
    const first = await s.run(2);
    expect(first.deferred).toBe(2);
    const done = s.rows(17).map((r) => r.triggerSource);
    expect(done).toContain('sleep:outcome:k17:t172:completed');
    expect(done).toContain('sleep:outcome:k17:t171:completed');
    expect(done).not.toContain('sleep:outcome:k17:t173:completed');
    await s.run(1);
    expect(s.rows(17).map((r) => r.triggerSource)).toContain('sleep:outcome:k17:t173:completed');
  });
});
