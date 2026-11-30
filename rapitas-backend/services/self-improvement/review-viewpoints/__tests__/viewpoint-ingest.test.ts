/**
 * viewpoint-ingest.test — every rejection source is recorded once with its type,
 * task, wording and fix (task 1586, acceptance 1).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  fakeClock,
  fakeEvents,
  fakeFailure,
  resetViewpointFakes,
  seedTransition,
} from './viewpoint-fake.fixture';

const { ingestViewpoints, readObservations } = await import('../viewpoint-store');
const { recordSelfVerifyMiss } = await import('../../../workflow/self-verify-miss/miss-record');
const { seedJob, seedEvent } =
  await import('../../../workflow/self-verify-miss/timeline-fake.fixture');

const NOW = new Date('2026-11-27T12:00:00Z');
/** After every miss has settled. */
const LATER = new Date(NOW.getTime() + 30 * 60_000);
const observed = () => readObservations(LATER);

beforeEach(() => {
  resetViewpointFakes();
  fakeClock.now = NOW;
});

const finding = (summary: string, extra: Record<string, unknown> = {}) => ({
  severity: 'major',
  summary,
  gating: true,
  ...extra,
});

describe('fixed inputs of acceptance 1', () => {
  test('each line is recorded with its type, task, text and fix', async () => {
    const lines: Array<[number, string, string | RegExp]> = [
      [1563, 'PR照会の例外で既知のPR番号を失い draft と判定する', 'query_failure'],
      [
        1563,
        '再読取の後に対象外へ変えた設定を、holdForRequiredMerge の CAS が守らない',
        'reorder_double_run',
      ],
      [
        1542,
        '既存失敗の分類経路 automated-verifier.ts:682 で本実行の passedCount が脱落し、一致する成功主張が tests-not-run で拒否される',
        /^learned_/,
      ],
      [1568, '自動検証に失敗しました（自動検証: lint=ok / typecheck=ok / test=NG(2)）', 'test_gap'],
      [
        1549,
        '翻訳キーを生成物の messages にだけ足し、messages/fragments を直していない',
        'i18n_source',
      ],
      [10, '生成物の routes/index.ts だけを手で直し、生成元を直していない', 'generated_only'],
      [11, '本物の呼び出しで確認しておらず、モックだけで配線が呼ばれていない', 'real_call'],
      [12, 'workflow-x.ts が300行の上限を超えた', 'file_size'],
    ];
    for (const [taskId, reason] of lines) seedTransition(taskId, 'verify_repair', { reason });
    await ingestViewpoints(LATER);
    const all = await observed();
    expect(all).toHaveLength(lines.length);
    for (const [taskId, text, type] of lines) {
      const o = all.find((x) => x.text === text)!;
      expect(o.taskId).toBe(taskId);
      if (typeof type === 'string') expect(o.typeId).toBe(type);
      else expect(o.typeId).toMatch(type);
      expect(o.fix.length).toBeGreaterThan(0);
    }
  });
});

describe('each source', () => {
  test('diff-review bounce keeps the juror repro and examples as the fix', async () => {
    seedTransition(1, 'verify_repair', {
      reason: '差分レビュー不合格: 受入基準1: [major] 照会に失敗すると落ちる（根拠: a.ts:3）',
      findings: [
        finding('照会に失敗すると落ちる', {
          evidence: 'services/a.ts:3',
          repro: 'DBを止める',
          examples: ['タイムアウト', '接続拒否'],
        }),
        finding('好みの問題', { gating: false }),
        finding('反証された指摘', { verification: 'refuted' }),
        finding('後回し', { deferred: 'follow_up' }),
      ],
    });
    await ingestViewpoints(LATER);
    const [o, ...rest] = await observed();
    expect(rest).toEqual([]);
    expect(o).toMatchObject({
      typeId: 'query_failure',
      taskId: 1,
      source: 'diff_review',
      text: '照会に失敗すると落ちる',
      files: ['services/a.ts'],
    });
    expect(o!.fix).toContain('DBを止める');
    expect(o!.fix).toContain('接続拒否');
  });

  test('stopped diff review records its reasons', async () => {
    seedTransition(2, 'adversarial_review_failed', {
      reasons: ['同じ操作が二重に実行される（根拠: services/b.ts:1）'],
      findings: [],
    });
    await ingestViewpoints(LATER);
    expect((await observed())[0]).toMatchObject({
      typeId: 'reorder_double_run',
      taskId: 2,
      source: 'diff_review',
      files: ['services/b.ts'],
    });
  });

  test('verification bounce records the unmet lines of verify.md', async () => {
    seedTransition(3, 'verify_repair', {
      reason: '検証に失敗しました',
      verifyContent:
        '## 全体判定: ❌ 検証失敗\r\n- ❌ 0件の一覧で services/c.ts が落ちる\r\n- ✅ 他',
    });
    await ingestViewpoints(LATER);
    const all = await observed();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ typeId: 'empty_input', taskId: 3, source: 'verify' });
    expect(all[0]!.files).toContain('services/c.ts');
  });

  test('requirement replan records the reason with the plan paths', async () => {
    seedTransition(4, 'requirement_evidence_replan', {
      reason: '上限ちょうどの扱いが要件と合わない',
      evidence: { planQuote: '`services/d.ts` を直す' },
      snapshot: { plan: '`services/e.ts`' },
    });
    await ingestViewpoints(LATER);
    expect((await observed())[0]).toMatchObject({
      typeId: 'boundary',
      taskId: 4,
      source: 'requirement',
      files: ['services/d.ts', 'services/e.ts'],
    });
  });

  test('cut-off rows keep their reason', async () => {
    seedTransition(5, 'verify_repair_non_convergence', {
      reason: '差分レビュー不合格: 冪等でない',
    });
    seedTransition(6, 'verify_repair_lifetime_exceeded', { reason: 'テストがない' });
    await ingestViewpoints(LATER);
    expect((await observed()).map((o) => [o.taskId, o.typeId, o.source]).sort()).toEqual([
      [5, 'idempotency', 'diff_review'],
      [6, 'test_gap', 'verify'],
    ]);
  });

  test('broken metadata and empty reasons are skipped, at most 10 per row', async () => {
    seedTransition(7, 'verify_repair', '{broken');
    seedTransition(7, 'verify_repair', { reason: '' });
    seedTransition(8, 'verify_repair', {
      reason: '差分レビュー不合格: x',
      findings: Array.from({ length: 14 }, (_, i) => finding(`指摘${i}の内容がまだ無い`)),
    });
    await ingestViewpoints(LATER);
    expect(await observed()).toHaveLength(10);
  });
});

describe('one rejection is counted once', () => {
  const reason = '差分レビュー不合格: 照会に失敗すると落ちる';
  const miss = async (taskId: number, text = reason) => {
    seedJob(taskId, `run-${taskId}`, { at: new Date(NOW.getTime() - 60_000) });
    expect(
      await recordSelfVerifyMiss({
        taskId,
        gate: 'diff_review',
        reason: text,
        files: ['services/a.ts'],
      }),
    ).toBe(true);
  };

  test('transition and miss of the same reason are one finding marked as a miss', async () => {
    await miss(20);
    seedTransition(20, 'verify_repair', { reason });
    await ingestViewpoints(LATER);
    const all = await observed();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ source: 'diff_review', selfVerifyMiss: true });
  });

  test('a blocked rejection matches the miss by its reasons headline', async () => {
    await miss(21, `${reason}\n付録`);
    seedTransition(21, 'adversarial_review_failed', { reasons: ['照会に失敗すると落ちる'] });
    await ingestViewpoints(LATER);
    expect((await observed()).map((o) => o.selfVerifyMiss)).toEqual([true]);
  });

  test('a miss younger than 10 minutes waits; without a transition it is recorded later', async () => {
    await miss(22);
    await ingestViewpoints(new Date(NOW.getTime() + 60_000));
    expect(await observed()).toEqual([]);
    await ingestViewpoints(LATER);
    expect((await observed())[0]).toMatchObject({
      source: 'miss',
      selfVerifyMiss: true,
      taskId: 22,
      files: ['services/a.ts'],
    });
  });

  test('a miss read before its transition is settled adds no second finding', async () => {
    await miss(23);
    await ingestViewpoints(new Date(NOW.getTime() + 60_000));
    seedTransition(23, 'verify_repair', { reason });
    await ingestViewpoints(LATER);
    expect(await observed()).toHaveLength(1);
  });

  test('an accepted review hold writes two transitions but one finding', async () => {
    const accepted = '差分レビュー不合格（人間が指摘を受け入れ）: 二重に実行される';
    seedTransition(24, 'verify_repair', { reason: accepted });
    // The second row is not there yet: the accepted bounce waits.
    await ingestViewpoints(new Date(NOW.getTime() + 60_000));
    expect(await observed()).toEqual([]);
    seedTransition(24, 'adversarial_review_failed', {
      source: 'review_hold_accept',
      reasons: [accepted],
      findings: [finding('二重に実行される')],
    });
    await ingestViewpoints(LATER);
    expect((await observed()).map((o) => o.text)).toEqual(['二重に実行される']);
  });

  test('the CLI path writes both rows for one bounce but one finding', async () => {
    seedTransition(25, 'verify_repair', { reason });
    seedTransition(25, 'adversarial_review_failed', {
      source: 'cli_epilogue',
      reasons: ['照会に失敗すると落ちる'],
    });
    await ingestViewpoints(LATER);
    expect(await observed()).toHaveLength(1);
  });

  test('two separate bounces with the same wording are two findings', async () => {
    seedTransition(26, 'verify_repair', { reason });
    seedTransition(26, 'verify_repair', { reason }, new Date(NOW.getTime() + 20 * 60_000));
    await ingestViewpoints(LATER);
    expect(await observed()).toHaveLength(2);
  });
});

describe('idempotency and failure', () => {
  test('re-running and running concurrently add nothing', async () => {
    seedTransition(30, 'verify_repair', { reason: '通知の既読状態を再起動後に復元していない' });
    seedTransition(31, 'verify_repair', { reason: '再起動の後、通知の既読状態が復元されない' });
    await Promise.all([ingestViewpoints(LATER), ingestViewpoints(LATER)]);
    await ingestViewpoints(LATER);
    const all = await observed();
    expect(all).toHaveLength(2);
    expect(new Set(all.map((o) => o.typeId)).size).toBe(1);
  });

  test('duplicate rows with one key read as one', async () => {
    seedTransition(32, 'verify_repair', { reason: 'テストがない' });
    await ingestViewpoints(LATER);
    const row = fakeEvents.find((e) => e.eventType === 'review_viewpoint_observed')!;
    seedEvent(row.eventType, row.correlationId!, row.payload, row.createdAt);
    expect(await observed()).toHaveLength(1);
  });

  test('a failed transition read records nothing and throws to the caller', async () => {
    seedTransition(33, 'verify_repair', { reason: 'テストがない' });
    fakeFailure.transitions = true;
    expect(ingestViewpoints(LATER)).rejects.toThrow('db down');
    fakeFailure.transitions = false;
    await ingestViewpoints(LATER);
    expect(await observed()).toHaveLength(1);
  });

  test('the occurrence time is the transition time, not the ingest time', async () => {
    seedTransition(34, 'verify_repair', { reason: 'テストがない' });
    await ingestViewpoints(LATER);
    expect((await observed())[0]!.occurredAt).toBe(NOW.toISOString());
  });
});
