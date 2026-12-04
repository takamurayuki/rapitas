/**
 * viewpoint-classify.test — one finding gets exactly one viewpoint type (task 1586).
 */
import { describe, expect, test } from 'bun:test';
import { classifyViewpoint, viewpointFeatures, viewpointSimilarity } from '../viewpoint-classify';

/** [task, finding text, expected type or learned] — the fixed inputs of acceptance 1. */
const FIXED: ReadonlyArray<readonly [number, string, string | RegExp]> = [
  [1563, 'PR照会の例外で既知のPR番号を失い draft と判定する', 'query_failure'],
  [
    1563,
    '再読取の後に対象外へ変えた設定を、holdForRequiredMerge の CAS が守らない',
    'reorder_double_run',
  ],
  [
    1542,
    '既存失敗の分類経路 automated-verifier.ts:682 で本実行の passedCount が脱落し、一致する成功主張が tests-not-run で拒否される',
    /^learned_[0-9a-f]{8}$/,
  ],
  [1568, '自動検証に失敗しました（自動検証: lint=ok / typecheck=ok / test=NG(2)）', 'test_gap'],
  [
    1549,
    '翻訳キーを生成物の messages にだけ足し、messages/fragments を直していない',
    'i18n_source',
  ],
  [1, '生成物の routes/index.ts だけを手で直し、生成元を直していない', 'generated_only'],
  [2, '本物の呼び出しで確認しておらず、モックだけで配線が呼ばれていない', 'real_call'],
  [3, 'workflow-x.ts が300行の上限を超えた', 'file_size'],
];

describe('classifyViewpoint fixed inputs', () => {
  test.each(FIXED)('task %i: %s', (_task, text, expected) => {
    const result = classifyViewpoint({ text, origin: 'diff_review' }, []);
    if (typeof expected === 'string') expect(result?.typeId).toBe(expected);
    else expect(result?.typeId).toMatch(expected);
  });
});

describe('classifyViewpoint order and boundaries', () => {
  test('empty and whitespace text are not recorded', () => {
    expect(classifyViewpoint({ text: '', origin: 'diff_review' }, [])).toBeNull();
    expect(classifyViewpoint({ text: ' \r\n ', origin: 'verify' }, [])).toBeNull();
  });

  test('the diff-review sub category is used only for diff-review findings', () => {
    const text = '受入基準2: [major] 一覧の並べ替えが未実装';
    expect(classifyViewpoint({ text, origin: 'diff_review' }, [])?.typeId).toBe('plan_gap');
    expect(classifyViewpoint({ text, origin: 'verify' }, [])?.typeId).toStartWith('learned_');
    expect(
      classifyViewpoint({ text: '計画外のファイルが混入している', origin: 'diff_review' }, [])
        ?.typeId,
    ).toBe('scope_drift');
  });

  test('an environment error from verification is not recorded, from diff review it is', () => {
    const text = 'ネットワークに接続できず ETIMEDOUT になる';
    expect(classifyViewpoint({ text, origin: 'verify' }, [])).toBeNull();
    const diff = classifyViewpoint({ text, origin: 'diff_review' }, []);
    expect(diff?.typeId).toStartWith('learned_');
    expect(diff?.bounceKind).toBe('environment');
    expect(classifyViewpoint({ text, origin: 'requirement' }, [])).not.toBeNull();
  });

  test('CRLF text classifies like LF text', () => {
    expect(classifyViewpoint({ text: '0件の入力で\r\n落ちる', origin: 'verify' }, [])?.typeId).toBe(
      'empty_input',
    );
  });
});

describe('learned type merging', () => {
  const first = '通知の既読状態をサーバー再起動後に復元していない';
  const second = 'サーバー再起動の後、通知の既読状態が復元されない';

  test('rewordings of one finding share a type, an unrelated one does not', () => {
    const a = classifyViewpoint({ text: first, origin: 'diff_review' }, [])!;
    const seeds = [{ typeId: a.typeId, text: first }];
    expect(classifyViewpoint({ text: second, origin: 'diff_review' }, seeds)?.typeId).toBe(
      a.typeId,
    );
    const other = classifyViewpoint(
      { text: '請求書の合計金額の端数処理が四捨五入になっている', origin: 'diff_review' },
      seeds,
    );
    expect(other?.typeId).not.toBe(a.typeId);
  });

  test('paths are not features, and fewer than 4 features never merge', () => {
    expect(viewpointFeatures('services/a/b.ts:3 を見る')).toEqual(viewpointFeatures('を見る'));
    expect(viewpointSimilarity('通知', '通知')).toBe(0);
  });

  test('equal similarity picks the smaller type id', () => {
    const seeds = [
      { typeId: 'learned_ffffffff', text: first },
      { typeId: 'learned_00000000', text: first },
    ];
    expect(classifyViewpoint({ text: second, origin: 'diff_review' }, seeds)?.typeId).toBe(
      'learned_00000000',
    );
  });
});
