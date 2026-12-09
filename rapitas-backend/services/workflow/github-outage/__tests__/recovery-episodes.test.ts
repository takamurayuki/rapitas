/**
 * github-outage — recurrence caps and the unreported-outage suspicion (task 1731)
 *
 * Per-episode re-run caps, and a status page that never reports the outage. Driven through the REAL
 * watcher tick; the fake GitHub world lives in recovery.test-support.ts.
 */
import { describe, test, expect, beforeAll, beforeEach } from 'bun:test';
import { spies, statusWith, run } from './watcher-harness';
import {
  loadRecoveryModules,
  resetRecoveryWorld,
  w,
  at,
  OUTAGE,
  addPr,
  tickAt,
  outageThenRecover,
} from './recovery.test-support';

beforeAll(loadRecoveryModules);
beforeEach(resetRecoveryWorld);

describe('障害の再発と期間単位の上限', () => {
  test.each(['success', 'failure'])(
    '確かめ直し中の再発では %s でも通常判定に進まない',
    async (conclusion) => {
      addPr(70, 700, {
        runs: [run(70, { conclusion: 'failure', createdAt: at(10) })],
        nextConclusion: conclusion,
      });
      await outageThenRecover();
      expect(w.calls).toEqual(['rerun:70']);
      w.status = OUTAGE;
      await tickAt(62);
      await tickAt(63);
      expect(spies.handleGreenPr).toHaveBeenCalledTimes(0);
      expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
      expect(w.state.getGithubOutageSnapshot().waiting[0]?.phase).toBe('held');
      w.status = statusWith();
      await tickAt(64);
      await tickAt(65);
      await tickAt(66);
      expect(
        conclusion === 'success' ? spies.handleGreenPr : spies.handleCiFailure,
      ).toHaveBeenCalled();
    },
  );

  test('head が変わっても同じ期間では起こし直しは2回まで', async () => {
    w.status = statusWith();
    addPr(71, 701, { keepEmpty: true });
    addPr(72, 702, { runs: [run(72, { status: 'in_progress', conclusion: null })] });
    const episodes = new Set<string>();
    for (let m = 0; m <= 180; m += 6) {
      await tickAt(m);
      const id = w.state.getOutageState().episode?.id;
      if (id) episodes.add(id);
    }
    expect(episodes.size).toBe(1);
    expect(w.calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(2);
    expect(w.state.getGithubOutageSnapshot().kind).toBe('none');
  });

  test.each([false, true])(
    '疑いの上限除外は実障害を通過しない（復旧済み=%s）',
    async (recovered) => {
      w.status = statusWith();
      const pr = addPr(73, 703, { emptyCommit: { ok: true, sha: 'noop' } });
      addPr(74, 704, { runs: [run(74, { status: 'in_progress', conclusion: null })] });
      for (let m = 0; m <= (recovered ? 90 : 78); m += 6) await tickAt(m);
      expect(w.state.getOutageState().prs['73#703']?.excluded).toBe('nudge_cap');
      pr.runs = [run(73, { conclusion: 'failure', createdAt: at(95) })];
      w.status = OUTAGE;
      spies.handleCiFailure.mockClear();
      await tickAt(96);
      expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
      expect(w.state.getGithubOutageSnapshot().waiting.some((w) => w.taskId === 73)).toBe(true);
    },
  );
});

describe('suspicion that the status page does not report', () => {
  test.each([false, true])(
    '前の期間の上限除外は次の疑いに持ち越さない（head変更=%s）',
    async (changedHead) => {
      w.status = statusWith();
      const pr = addPr(73, 703, { emptyCommit: { ok: true, sha: 'noop' } });
      addPr(74, 704, { runs: [run(74, { status: 'in_progress', conclusion: null })] });
      for (let m = 0; m <= 78; m += 6) await tickAt(m);
      const firstEpisode = w.state.getOutageState().episode?.id;
      expect(firstEpisode).toBeDefined();
      expect(w.state.getOutageState().prs['73#703']?.excluded).toBe('nudge_cap');
      await tickAt(84);
      await tickAt(90);
      expect(w.state.getGithubOutageSnapshot().kind).toBe('none');
      expect(w.calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(2);
      if (changedHead) pr.headSha = 'sha-second-episode';
      pr.runs = [run(73, { conclusion: 'failure', createdAt: at(95) })];
      addPr(75, 705, {
        runs: [run(75, { status: 'queued', conclusion: null, createdAt: at(70), jobCount: 0 })],
      });
      await tickAt(96); // 新しい候補を次の周回の観測対象にする。
      spies.handleCiFailure.mockClear();
      for (const m of [102, 103]) {
        await tickAt(m);
        expect(w.state.getGithubOutageSnapshot().kind).toBe('suspected');
        expect(w.state.getOutageState().episode?.id).not.toBe(firstEpisode);
        expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
        expect(w.state.getGithubOutageSnapshot().waiting.some((w) => w.taskId === 73)).toBe(true);
      }
    },
  );

  test('a run left stuck after the status page turns operational is re-kicked, then the PR merges', async () => {
    addPr(59, 509, {
      runs: [run(13, { status: 'queued', conclusion: null, createdAt: at(5), jobCount: 0 })],
    });
    await tickAt(0); // outage
    w.status = statusWith();
    await tickAt(60); // operational, but the run is still stuck → suspected (same episode)
    expect(w.state.getGithubOutageSnapshot().kind).toBe('suspected');
    expect(w.calls).toEqual(['cancel:13']);
    await tickAt(66); // the cancel landed → the gate re-runs it → the symptom is gone
    expect(w.calls).toEqual(['cancel:13', 'rerun:13']);
    await tickAt(67); // second `none` → recovered → re-checked → green
    expect(w.state.getGithubOutageSnapshot().kind).toBe('none');
    expect(w.calls.at(-1)).toBe('handleGreenPr');
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
  });

  test('a PR that stays empty after two re-kicks is taken out and the suspicion ends', async () => {
    w.status = statusWith();
    addPr(60, 600, { runs: [] }); // never gets a run, even after re-kicks
    w.prs.get(600)!.emptyCommit = { ok: true, sha: 'noop' };
    const b = addPr(61, 601, { runs: [run(14, { status: 'in_progress', conclusion: null })] });
    const ciFailuresAt: number[] = [];
    spies.handleCiFailure.mockImplementation(async () => {
      ciFailuresAt.push(w.clock);
    });
    let suspectedFrom = 0;
    for (let m = 0; m <= 150; m += 6) {
      if (m === 30)
        Object.assign(b.runs[0]!, {
          status: 'completed',
          conclusion: 'failure',
          createdAt: at(-200),
        });
      await tickAt(m);
      if (!suspectedFrom && w.state.getGithubOutageSnapshot().kind === 'suspected')
        suspectedFrom = w.clock;
    }
    expect(suspectedFrom).toBeGreaterThan(0);
    expect(w.calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(2);
    expect(w.state.getGithubOutageSnapshot().kind).toBe('none');
    const recoveredAt = ciFailuresAt[0] ?? 0;
    expect(recoveredAt).toBeGreaterThan(suspectedFrom);
    expect(spies.handlePendingTimeout.mock.calls.length).toBeGreaterThan(0); // A judged as usual
  });

  test('a conflicting (DIRTY) PR with no run is not a symptom: processed every tick', async () => {
    w.status = statusWith();
    addPr(62, 602, { runs: [], mergeState: 'DIRTY' });
    addPr(63, 603, { runs: [run(15, { status: 'in_progress', conclusion: null })] });
    for (const m of [0, 6, 30]) await tickAt(m);
    expect(w.state.getGithubOutageSnapshot().kind).toBe('none');
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(6);
  });
});
