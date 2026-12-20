/**
 * outcome-reconsolidation テスト
 *
 * Re-weighing used knowledge by what happened to the task afterwards: the
 * usage scope (worker `used:true`, ラピ single/adopted without asOf), the
 * outcome classes, idempotency of a re-run, the delta when an outcome
 * worsens, and that the nightly runner keeps going when one stage throws.
 * No mock.module: the DB is an in-memory stand-in injected through the
 * stage's arguments. Edge cases are in outcome-reconsolidation.edge.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { NOW, at, setup } from './outcome-fixture.test-support';
import { runKnowledgeSleep } from './nightly';

describe('runOutcomeReconsolidation', () => {
  test('(a) worker used:true and the task completed raises confidence with a reasoned row', async () => {
    const s = setup();
    s.entry(1);
    s.task(10, 'done', at('2026-11-29T12:00:00Z'));
    s.workerUse(10, 1);
    const res = await s.run();
    expect(res.applied).toBe(1);
    expect(s.conf(1)).toBeCloseTo(0.85, 5);
    const rows = s.rows(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].triggerSource).toBe('sleep:outcome:k1:t10:completed');
    expect(String(rows[0].predictionError)).toContain('タスク #10');
    expect(String(rows[0].predictionError)).toContain('完了');
    expect(rows[0].errorMagnitude).toBeCloseTo(0.05, 5);
    expect(rows[0].previousContent).toBe('body 1');
    expect(rows[0].newContent).toBe('body 1');
  });

  test('(b) ラピ adopted, bounced after the recall lowers confidence', async () => {
    const s = setup();
    s.entry(2);
    s.task(20);
    s.rapiUse(20, 2, at('2026-11-29T09:00:00Z'));
    s.bounce(20, at('2026-11-29T11:00:00Z'));
    await s.run();
    expect(s.conf(2)).toBeCloseTo(0.75, 5);
    expect(s.rows(2)[0].triggerSource).toBe('sleep:outcome:k2:t20:bounced');
  });

  test('(c) the same normalized reason twice in one task is a recurrence (-0.10)', async () => {
    const s = setup();
    s.entry(3);
    s.task(30);
    s.workerUse(30, 3);
    s.bounce(30, at('2026-11-29T11:00:00Z'), '検査 12 件が失敗 src/a.ts');
    s.bounce(30, at('2026-11-29T13:00:00Z'), '検査 7 件が失敗 src/b.ts');
    await s.run();
    expect(s.conf(3)).toBeCloseTo(0.7, 5);
    expect(s.rows(3).map((r) => r.triggerSource)).toEqual(['sleep:outcome:k3:t30:recurred']);
  });

  test('(d) running twice on the same input changes nothing the second time', async () => {
    const s = setup();
    s.entry(4);
    s.task(40, 'done', at('2026-11-29T12:00:00Z'));
    s.workerUse(40, 4);
    await s.run();
    const second = await s.run();
    expect(second.applied).toBe(0);
    expect(second.skippedDuplicate).toBe(1);
    expect(s.rows(4)).toHaveLength(1);
    expect(s.conf(4)).toBeCloseTo(0.85, 5);
  });

  test('(e) bounced then recurred adds only the -0.05 difference', async () => {
    const s = setup();
    s.entry(5);
    s.task(50);
    s.workerUse(50, 5);
    s.bounce(50, at('2026-11-29T11:00:00Z'));
    await s.run();
    expect(s.conf(5)).toBeCloseTo(0.75, 5);
    s.bounce(50, at('2026-11-29T15:00:00Z'));
    await s.run();
    expect(s.conf(5)).toBeCloseTo(0.7, 5);
    const r = s.rows(5);
    expect(r).toHaveLength(2);
    expect(r[1].triggerSource).toBe('sleep:outcome:k5:t50:recurred');
    expect(r[1].errorMagnitude).toBeCloseTo(0.05, 5);
  });

  test('(f) three recalls of one entry in one bounced task are one unit', async () => {
    const s = setup();
    s.entry(6);
    s.task(60);
    for (const h of ['06', '07', '08']) s.rapiUse(60, 6, at(`2026-11-29T${h}:00:00Z`));
    s.bounce(60, at('2026-11-29T11:00:00Z'));
    await s.run();
    expect(s.rows(6)).toHaveLength(1);
    expect(s.conf(6)).toBeCloseTo(0.75, 5);
    expect(s.t.knowledgeEntry.rows.find((r) => r.id === 6)?.forgettingStage).toBe('active');
  });

  test('(g) used:false, rejected role and asOf recalls are not reweighed', async () => {
    const s = setup();
    s.entry(7);
    s.task(70, 'done', at('2026-11-29T12:00:00Z'));
    s.workerUse(70, 7, false);
    s.rapiUse(70, 7, at('2026-11-29T09:00:00Z'), 'rejected');
    s.rapiUse(70, 7, at('2026-11-29T09:00:00Z'), 'single', '2026-11-01T00:00:00Z');
    const res = await s.run();
    expect(res.applied).toBe(0);
    expect(s.rows(7)).toHaveLength(0);
    expect(s.conf(7)).toBeCloseTo(0.8, 5);
  });
});

describe('runKnowledgeSleep', () => {
  test('a throwing stage is recorded and the next stage still runs', async () => {
    const calls: string[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    const summary = await runKnowledgeSleep(NOW, {
      readCursor: async () => 7,
      readMergeCursor: async () => null,
      recon: async () => {
        calls.push('recon');
        throw new Error('boom');
      },
      stale: async (_deadline, cursor) => {
        calls.push(`stale:${cursor}`);
        return {
          checked: 1,
          marked: 0,
          cleared: 0,
          skippedTheme: 0,
          nextCursor: 8,
          timedOut: false,
        };
      },
      merge: async () => {
        calls.push('merge');
        return {
          clusters: 0,
          merged: 0,
          skippedLlm: 0,
          aborted: 0,
          restored: 0,
          reembedded: 0,
          timedOut: false,
          errored: 0,
          nextCursor: null,
        };
      },
      record: async (payload) => {
        recorded.push(payload);
      },
    });
    expect(calls).toEqual(['recon', 'stale:7', 'merge']);
    expect(summary?.recon).toEqual({ error: 'boom' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].staleCursor).toBe(8);
    expect(recorded[0].recon).toEqual({ error: 'boom' });
  });
});
