/**
 * verify-repeat-reason tests
 *
 * Which per-run values the comparison ignores, which differences it keeps, and
 * how the consecutive run of one rejection reason is counted.
 */
import { describe, test, expect } from 'bun:test';
import {
  buildRepeatedReasonDetail,
  detectRepeatedReason,
  normalizeRepairReason,
  REPEATED_REASON_LIMIT,
} from './verify-repeat-reason';
import {
  FIX_WHOLE_KIND_TEXT,
  JURY_REPAIR_APPENDIX_MARKER,
  METHOD_REVIEW_PREFIX,
} from './jury-repair-reason';
import { quoteEvidenceLine } from './verify-repeat-evidence';

const UUID_1 = '675b7a82-2834-4f0c-b697-3481a12f1896';
const UUID_2 = '0d1e2f3a-9b8c-4d7e-a6f5-112233445566';

describe('normalizeRepairReason', () => {
  test.each<[string, string, string]>([
    ['runId (UUID)', `job ${UUID_1} has no run`, `job ${UUID_2} has no run`],
    ['大文字の UUID', `job ${UUID_1.toUpperCase()} x`, `job ${UUID_2} x`],
    ['sha キーワードの直後', 'claimed sha abc123 differs', 'claimed sha 9999 differs'],
    ['revision の直後', 'job revision 1a2b3c4d5e', 'job revision 0000000'],
    ['単独の sha', 'head 1a2b3c4 is stale', 'head 9f8e7d6c5b4a is stale'],
    ['ISO 日時', 'at 2026-12-05T01:02:03.456Z failed', 'at 2026-11-30T23:59:59+09:00 failed'],
    ['日付', 'since 2026-12-05', 'since 2026-12-04'],
    ['時刻', 'at 01:02:03 failed', 'at 23:59:59.100 failed'],
    ['ミリ秒', 'timeout after 1200ms', 'timeout after 15 ms'],
    ['秒', 'took 3.5s', 'took 41 seconds'],
    ['日本語の所要時間', '30秒で停止', '125秒で停止'],
    ['複合の所要時間', 'ran for 1m 30s', 'ran for 12m05s'],
    ['空白', 'a  b\n c ', 'a b c'],
    ['文末の sha', 'stale head 1a2b3c4.', 'stale head 9f8e7d6.'],
    ['ファイル名と並ぶ sha', 'a.test.ts at 1a2b3c4', 'a.test.ts at 9f8e7d6'],
    ['sha の範囲', 'range 1a2b3c4..9f8e7d6', 'range 5e6f7a8..0b1c2d3'],
    ['パス内の UUID', `logs/${UUID_1}.log`, `logs/${UUID_2}.log`],
  ])('%s の違いは同じ理由になる', (_name, a, b) => {
    expect(normalizeRepairReason(a)).toBe(normalizeRepairReason(b));
  });

  test.each<[string, string, string]>([
    ['失敗件数', 'tests.failed claimed 0, measured 3', 'tests.failed claimed 0, measured 2'],
    ['終了コード', 'exit code 1', 'exit code 2'],
    ['PR 番号', 'PR #1718 is DIRTY', 'PR #1719 is DIRTY'],
    ['長い件数 (数字だけ)', 'measured 12345678 rows', 'measured 12345679 rows'],
    ['ゲート名', 'lint=NG(1)', 'typecheck=NG(1)'],
    ['ファイル名', 'services/a.test.ts failed', 'services/b.test.ts failed'],
    ['行と列', 'foo.ts:12:34 error', 'foo.ts:12:35 error'],
    ['16進のファイル名', 'tests/abc1234.test.ts failed', 'tests/abc1235.test.ts failed'],
    ['パスの無い16進のファイル名', 'abc1234.ts failed', 'abc1235.ts failed'],
    ['16進のディレクトリ名', 'src/abc1234/index failed', 'src/abc1235/index failed'],
    ['Windows のパス', String.raw`src\abc1234\a failed`, String.raw`src\abc1235\a failed`],
    ['日付入りのファイル名', 'docs/audit-2026-12-05.md', 'docs/audit-2026-12-04.md'],
    ['時間入りのファイル名', 'tests/retry-5s.test.ts', 'tests/retry-9s.test.ts'],
    ['複合の時間入りのファイル名', 'step-1m30s.ts', 'step-2m30s.ts'],
    ['commit の後ろのファイル名', 'see commit cafe.test.ts', 'see commit beef.test.ts'],
    ['語に続く16進らしい字', 'commitadded failed', 'commitfaded failed'],
    ['ハイフンでつないだ名前', 'gate abc1234-check', 'gate abc1235-check'],
    ['引用内のファイル名', '«❌ tests/abc1234.test.ts»', '«❌ tests/abc1235.test.ts»'],
  ])('%s の違いは別の理由になる', (_name, a, b) => {
    expect(normalizeRepairReason(a)).not.toBe(normalizeRepairReason(b));
  });

  // Every way a value can be part of a name, crossed with every kind of per-run value.
  const NAME_SHAPES = [
    '%.ts',
    '%.desktop',
    '%.snapshot',
    '%.properties',
    '%.7z',
    '%.3gp',
    '%.test.ts.snap',
    '%@2x.png',
    '%+extra',
    '%~1',
    '%_old',
    'x_%',
    '.%',
    'name.%',
    'dir/%',
    '%/index',
    '@scope/%',
    '%テスト.md',
    'テスト%.md',
  ];
  const VALUE_PAIRS: [string, string][] = [
    ['abc1234', 'abc1235'],
    ['2026-12-05', '2026-12-04'],
    ['30s', '31s'],
    ['1m30s', '2m30s'],
  ];

  test.each(NAME_SHAPES)('名前の形 %s の中の値が違えば別の理由になる', (shape) => {
    for (const [a, b] of VALUE_PAIRS) {
      const key = (v: string) => normalizeRepairReason(`${shape.replaceAll('%', v)} failed`);
      expect(key(a)).not.toBe(key(b));
    }
  });

  test.each(['% failed', '(%) failed', '"%", failed', 'value=% failed', 'failed at %.'])(
    '語全体が値なら同じ理由になる: %s',
    (shape) => {
      for (const [a, b] of VALUE_PAIRS) {
        const key = (v: string) => normalizeRepairReason(shape.replaceAll('%', v));
        expect(key(a)).toBe(key(b));
      }
    },
  );

  // A run or job id need not be a UUID: whatever stands in an id position is per-run.
  test.each<[string, string, string]>([
    ['job % has no passing run', '4821', '4822'],
    ['job % status is failed', '7', '12'],
    ['job % measured ok=false', 'j-98ab12', 'j-77cd34'],
    ['job #% failed', '12', '13'],
    ['claimed runId % but the job found is 1', '1001', '1002'],
    ['claimed runId 1 but the job found is %', '1001', '1002'],
    ['no verification job found for runId %', 'run_8fk2j9', 'run_3hd7q1'],
    ['runId=% failed', '1796465127374', '1796465946067'],
    ['{"runId":"%"}', '55', '56'],
    ['jobId: % / run id % ', 'a1', 'b2'],
    ['executionId %, session id %.', '331', '332'],
    ['run #% was interrupted', '90211', '90388'],
    ['ジョブ #% は失敗', '41', '42'],
    ['job % recorded no passed-test count', '41', '42'],
    ['job % changes documentation only, so lint must have run', '41', '42'],
    ['ジョブID: % / 実行ID=%', '41', '42'],
    ['https://github.com/o/r/actions/runs/%/job/% failed', '37212345678', '37299999999'],
    ['«job % has no passing run» tail', '1700000000001', '1700000000002'],
  ])('ID の位置の値は同じ理由になる: %s', (shape, a, b) => {
    const key = (id: string) => normalizeRepairReason(shape.replaceAll('%', id));
    expect(key(a)).toBe(key(b));
  });

  test.each<[string, string, string]>([
    ['run の後の少ない回数', 'run 3 times', 'run 4 times'],
    ['id でない語の後の件数', '12 jobs: found is 5', '12 jobs: found is 6'],
    ['job の後のファイル名', 'job abc1234.test.ts', 'job abc1235.test.ts'],
    ['job の後のパス', 'job src/a1/x', 'job src/a2/x'],
    ['job 名 (ハイフン連結)', 'check job-1001 failed', 'check job-1002 failed'],
    ['id の後に続く件数', 'job 4821 measured 3', 'job 4821 measured 2'],
    ['短いパス内の番号', 'src/jobs/12/x', 'src/jobs/13/x'],
  ])('ID の位置でない違いは別の理由になる: %s', (_name, a, b) => {
    expect(normalizeRepairReason(a)).not.toBe(normalizeRepairReason(b));
  });

  // A number after a bare noun can be a count; erasing it would stop a task that is progressing.
  const COUNT_SHAPES = [
    'run % times without success',
    'Failed to run % tests',
    'Could not run % checks',
    'run % failed',
    'tests run % has 1 failure',
    'job % times',
    'retried the job % times',
    'execution % retries left',
    'session % messages lost',
    'ジョブ % 件が失敗',
    'ジョブ%個が残った',
    '実行 % 回で失敗',
    'run id missing in % places',
    'src/jobs/%/x failed',
    '/api/runs/% returned 500',
  ];

  test.each(COUNT_SHAPES)('件数の位置は残す: %s', (shape) => {
    const values = ['3', '4', '1000', '1001', '1200', '70000', '80000', '90000', '1000000'];
    const keys = values.map((v) => normalizeRepairReason(shape.replaceAll('%', v)));
    expect(new Set(keys).size).toBe(values.length);
  });

  test.each(['run % tests', 'job % failed', 'ジョブ % は失敗'])(
    '数字を含む名前は残す: %s',
    (shape) => {
      const keys = ['e2e', 'i18n', 'utf8', 'sha1'].map((v) =>
        normalizeRepairReason(shape.replaceAll('%', v)),
      );
      expect(new Set(keys).size).toBe(4);
    },
  );

  test('引用の120字で末尾が欠けた UUID も同じ理由になる', () => {
    // The quote cuts the line at 120 chars, here in the middle of the id.
    const line = (id: string) => `${'x'.repeat(100)} ${id}`;
    expect(normalizeRepairReason(quoteEvidenceLine(line(UUID_1)))).toBe(
      normalizeRepairReason(quoteEvidenceLine(line(UUID_2))),
    );
  });

  test.each(['job', 'runId', 'but the job found is'])(
    '%s の直後で先頭数桁だけ残った UUID も同じ理由になる',
    (keyword) => {
      expect(normalizeRepairReason(`«claimed ${keyword} 675b7a»`)).toBe(
        normalizeRepairReason(`«claimed ${keyword} 0d1»`),
      );
    },
  );

  test('引用の末尾でも、id の位置でない件数は残す', () => {
    expect(normalizeRepairReason('«measured 3»')).not.toBe(normalizeRepairReason('«measured 2»'));
  });

  test('差分レビューの付録は比較に含めない', () => {
    const a = `差分レビュー不合格: x${JURY_REPAIR_APPENDIX_MARKER}\n- 反例A`;
    const b = `差分レビュー不合格: x${JURY_REPAIR_APPENDIX_MARKER}\n- 反例B`;
    expect(normalizeRepairReason(a)).toBe(normalizeRepairReason(b));
  });

  test.each(['', '   \n ', `${JURY_REPAIR_APPENDIX_MARKER}\n- 反例`])(
    '空の理由は null: %j',
    (r) => {
      expect(normalizeRepairReason(r)).toBeNull();
    },
  );
});

describe('detectRepeatedReason', () => {
  const A = 'reason A';
  const B = 'reason B';

  test('閾値は3', () => {
    expect(REPEATED_REASON_LIMIT).toBe(3);
  });

  test('treats reasons differing only in the review section as the same (task 1955)', () => {
    const withSection = (n: number) =>
      `${A}\n\n【差分レビューの指摘（同じ周回）】\n- [major] 指摘${n}（根拠: a.ts:${n}）`;
    const verdict = detectRepeatedReason(withSection(3), [withSection(1), withSection(2)]);
    expect(verdict.cutoff).toBe(true);
    expect(verdict.repeatedReason).toBe(A);
  });

  test.each<[string, string, (string | null)[], number | null]>([
    ['過去なし', A, [], null],
    ['2回目はまだ', A, [A], null],
    ['3回目で停止', A, [A, A], 3],
    ['4回目以降も連続数を返す', A, [A, A, A], 4],
    ['A,A,B は継続', B, [A, A], null],
    ['A,A,B,B は継続', B, [A, A, B], null],
    ['B が3回続けば停止', B, [A, A, B, B], 3],
    ['A,A,B,A は数え直し', A, [A, A, B], null],
    ['理由の無い行は連続を切る', A, [A, A, null], null],
    ['切れ目より後だけを数える', A, [A, null, A], null],
    ['空の理由は数えない', ' ', [' ', ' '], null],
  ])('%s', (_name, current, prior, count) => {
    const verdict = detectRepeatedReason(current, prior);
    expect(verdict.cutoff).toBe(count !== null);
    expect(verdict.count).toBe(count ?? undefined);
  });

  const review = `x${JURY_REPAIR_APPENDIX_MARKER}\n${FIX_WHOLE_KIND_TEXT}\n${METHOD_REVIEW_PREFIX}規則にする`;

  test('方式見直しの初回は不成立、2回目は成立', () => {
    expect(detectRepeatedReason(review, ['x', 'x']).cutoff).toBe(false);
    expect(detectRepeatedReason(review, ['x', review]).cutoff).toBe(true);
  });

  test('返す理由の本文は付録を除いた今回の理由', () => {
    expect(detectRepeatedReason(review, ['x', review]).repeatedReason).toBe('x');
  });
});

describe('buildRepeatedReasonDetail', () => {
  test('回数と理由を含み、本文は500字まで', () => {
    const detail = buildRepeatedReasonDetail(`${'a'.repeat(500)}TAIL`, 3);
    expect(detail).toContain('3回');
    expect(detail).toContain('残りの回数を使わず');
    expect(detail).toContain('a'.repeat(500));
    expect(detail).not.toContain('TAIL');
  });
});
