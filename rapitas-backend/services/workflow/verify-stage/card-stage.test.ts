/**
 * card-stage.test
 *
 * Which recorded stage a task card names: nesting, the gap between two stages,
 * failures, settled publications and records of an earlier boot.
 */
import { describe, expect, test } from 'bun:test';
import { pickCardStage, type CardStageRecords } from './card-stage';
import { VERIFY_STAGES, type VerifyStage, type VerifyStageResult } from './stage-types';

const BOOT = 'this-boot';

/** [stage, startedOrder, result, finishedOrder, instanceId] */
type Spec = [VerifyStage, number, VerifyStageResult | null, number?, string?];

const records = (specs: Spec[], settleOrders: number[] = []): CardStageRecords => ({
  stages: specs.map(([stage, startedOrder, result, finishedOrder, instanceId]) => ({
    stage,
    result,
    startedOrder,
    finishedOrder: finishedOrder ?? -1,
    started: { instanceId: instanceId ?? BOOT },
  })),
  settles: settleOrders.map((order) => ({ order })),
});

const pick = (specs: Spec[], settles?: number[]) => pickCardStage(records(specs, settles), BOOT);

describe('pickCardStage', () => {
  test.each([
    ['pre_save_check', 'check'],
    ['local_commit', 'check'],
    ['verification_gate', 'check'],
    ['harness_sync', 'sync'],
    ['base_sync', 'sync'],
    ['base_sync_gate', 'recheck'],
    ['reverification_gate', 'recheck'],
    ['push', 'publish'],
    ['pr_creation', 'publish'],
    ['diff_review', null],
  ] as const)('実行中の %s は %s', (stage, expected) => {
    expect(pick([[stage, 0, null]])).toBe(expected);
  });

  test('すべての段に対応がある', () => {
    expect(
      VERIFY_STAGES.filter((s) => s !== 'diff_review').map((s) => pick([[s, 0, null]])),
    ).toEqual(expect.not.arrayContaining([null]));
  });

  test('記録が0件なら null', () => {
    expect(pick([])).toBeNull();
    expect(pick([], [0])).toBeNull();
  });

  test('入れ子と隙間の段を選ぶ', () => {
    // 内側の再検査が取り込みより優先される
    expect(
      pick([
        ['base_sync', 0, null],
        ['base_sync_gate', 1, null],
      ]),
    ).toBe('recheck');
    // 段と段の間は直前に通った段
    expect(
      pick([
        ['pre_save_check', 0, 'passed', 1],
        ['local_commit', 2, 'passed', 3],
        ['base_sync', 4, 'passed', 5],
      ]),
    ).toBe('sync');
    // 省略された段は隙間の表示に使わない
    expect(
      pick([
        ['local_commit', 0, 'passed', 1],
        ['harness_sync', 2, 'skipped', 3],
      ]),
    ).toBe('check');
  });

  test('境界5 再検査の失敗では段階を出さない', () => {
    expect(
      pick([
        ['base_sync', 0, null],
        ['base_sync_gate', 1, 'failed', 2],
      ]),
    ).toBeNull();
    expect(
      pick(
        [
          ['base_sync', 0, 'failed', 3],
          ['base_sync_gate', 1, 'failed', 2],
        ],
        [4],
      ),
    ).toBeNull();
  });

  test('失敗した段の後に次の段が始まれば表示する', () => {
    expect(
      pick([
        ['harness_sync', 0, 'failed', 1],
        ['verification_gate', 2, null],
      ]),
    ).toBe('check');
  });

  test('直近の終了記録より前の段は使わない', () => {
    expect(pick([['pr_creation', 0, 'passed', 1]], [2])).toBeNull();
    // 次の公開で通った段は使う
    expect(
      pick(
        [
          ['pr_creation', 0, 'failed', 1],
          ['pre_save_check', 3, 'passed', 4],
        ],
        [2],
      ),
    ).toBe('check');
  });

  test('前の起動の段は出さない', () => {
    expect(pick([['base_sync', 0, null, -1, 'earlier-boot']])).toBeNull();
    expect(pick([['push', 0, 'passed', 1, 'earlier-boot']])).toBeNull();
  });

  test('一覧に無い段の名前は null', () => {
    expect(pick([['deploy' as VerifyStage, 0, null]])).toBeNull();
  });
});

describe('post-verify state for each running stage (task 1875)', () => {
  test('each stage running yields a preparing word; diff_review yields none', async () => {
    const { derivePostVerifyState } = await import('./post-verify-state');
    for (const stage of VERIFY_STAGES) {
      const got = derivePostVerifyState({
        taskStatus: 'in-progress',
        haltReason: null,
        gate: null,
        decided: true,
        live: true,
        records: {
          stages: [{ stage, result: null, startedOrder: 0, finishedOrder: -1 }],
          settles: [],
        },
        delivery: null,
        awaitingCi: false,
      });
      expect(got?.state ?? null).toBe(stage === 'diff_review' ? null : 'pr_preparing');
    }
  });
});
