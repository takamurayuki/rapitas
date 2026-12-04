/**
 * verify-draft-build テスト
 *
 * 下書きに、変更ファイル表・テスト件数・各ゲートの結果が入ることを固定する。
 */
import { expect, test } from 'bun:test';
import {
  buildVerifyDraft,
  toDraftSource,
  DRAFT_MAX_FILES,
  fromVerificationResult,
  fromMeasuredJob,
  checkState,
} from './verify-draft-build';

const checks = [
  { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 12 },
  { name: 'lint', ran: true, ok: false, errorCount: 2 },
  { name: 'runtime', ran: true, ok: true, errorCount: 0, unverifiable: true },
  { name: 'format', ran: false, errorCount: 0 },
];

test('変更ファイル表・テスト件数・各ゲートの結果が下書きに入る', () => {
  const md = buildVerifyDraft({ checks, changedFiles: ['a/b.ts', 'c.test.ts'] });
  expect(md).toContain('| a/b.ts |');
  expect(md).toContain('| c.test.ts |');
  expect(md).toContain('通過: 12');
  expect(md).toContain('| lint | 失敗 |');
  expect(md).toContain('| test | 合格 |');
  expect(md).toContain('| runtime | 未検証 |');
  expect(md).toContain('| format | 未実行 |');
  expect(md).toContain('json:verify-criteria');
});

test('変更ファイル0件・テスト未実行は 0 件と書かず未実行と書く', () => {
  const md = buildVerifyDraft({ checks: [], changedFiles: [] });
  expect(md).toContain('変更ファイルは 0 件');
  expect(md).toContain('未実行');
});

test('passedCount が無いと件数は未計測（0 ではない）', () => {
  const md = buildVerifyDraft({
    checks: [{ name: 'test', ran: true, ok: true, errorCount: 0 }],
    changedFiles: [],
  });
  expect(md).toContain('通過: 未計測');
  expect(md).not.toContain('通過: 0');
});

test('200件ちょうどは全件、201件は先頭200件と他1件', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`);
  const exact = buildVerifyDraft({ checks: [], changedFiles: files(DRAFT_MAX_FILES) });
  expect(exact).toContain('| f199.ts |');
  expect(exact).not.toContain('他 ');
  const over = buildVerifyDraft({ checks: [], changedFiles: files(DRAFT_MAX_FILES + 1) });
  expect(over).not.toContain('| f200.ts |');
  expect(over).toContain('| 他 1 件 |');
});

test('パイプを含むパスは表を壊さない', () => {
  expect(buildVerifyDraft({ checks: [], changedFiles: ['a|b.ts'] })).toContain('| a\\|b.ts |');
});

test('toDraftSource は欠けた欄を既定値で埋める', () => {
  expect(toDraftSource({})).toEqual({ checks: [], changedFiles: [], runId: null, revision: null });
});

test('種別列を出し、入力にない変更種別は推測しない', () => {
  const md = buildVerifyDraft({ checks, changedFiles: ['new.ts'] });
  expect(md).toContain('| ファイル | 種別 |');
  expect(md).toContain('| new.ts | 未計測 |');
});

test('全条件を単一の criteria 配列に書く指示を渡す', () => {
  const md = buildVerifyDraft({ checks, changedFiles: [] });
  expect(md).toContain('全ての受入条件を1つの `criteria` 配列');
  expect(md).toContain('ブロックは文書全体で1個');
});

test('自己検証ジョブと検証ゲートの入力をそれぞれ下書きへ変換できる', () => {
  const job = {
    status: 'completed',
    runId: 'run-1626',
    revision: 'abc',
    changedFiles: ['a.ts'],
    checks,
  };
  const source = fromMeasuredJob(job);
  expect(source).toMatchObject({
    runId: 'run-1626',
    revision: 'abc',
    changedFiles: ['a.ts'],
    checks,
  });
  expect(buildVerifyDraft(source)).toContain('通過: 12');
  expect(
    fromVerificationResult({
      ok: true,
      verdict: 'pass',
      summary: '',
      changedFiles: ['a.ts'],
      checks: [],
    }),
  ).toEqual({ checks: [], changedFiles: ['a.ts'], runId: null, revision: null });
});

// 反例表: ok 省略を合格にしない（差し戻し指摘3）
const stateCases: Array<[string, Parameters<typeof checkState>[0], string]> = [
  ['ok省略・件数0を明示', { name: 'x', ran: true, errorCount: 0, failedCount: 0 }, 'passed'],
  ['ok省略・failedCount無し', { name: 'x', ran: true, errorCount: 0 }, 'indeterminate'],
  ['ok省略・errorCount:1', { name: 'x', ran: true, errorCount: 1 }, 'failed'],
  ['ok省略・failedCount:2', { name: 'x', ran: true, errorCount: 0, failedCount: 2 }, 'failed'],
  ['ok:true', { name: 'x', ran: true, ok: true, errorCount: 0 }, 'passed'],
  ['ok:false', { name: 'x', ran: true, ok: false, errorCount: 0 }, 'failed'],
  [
    'ok:true でも failedCount>0',
    { name: 'x', ran: true, ok: true, errorCount: 0, failedCount: 1 },
    'failed',
  ],
  [
    'indeterminate フラグ',
    { name: 'x', ran: true, ok: true, errorCount: 0, indeterminate: true },
    'indeterminate',
  ],
  ['未実行', { name: 'x', ran: false, ok: false, errorCount: 3 }, 'skipped'],
  ['notExecuted', { name: 'x', ran: true, ok: false, errorCount: 0, notExecuted: true }, 'skipped'],
  [
    'unverifiable',
    { name: 'x', ran: true, ok: false, errorCount: 0, unverifiable: true },
    'unverified',
  ],
];
test.each(stateCases)('checkState: %s は %s', (_n, check, expected) => {
  expect(checkState(check)).toBe(expected as ReturnType<typeof checkState>);
});

test('合否不明の検査は下書きで合格と表示しない', () => {
  const md = buildVerifyDraft({
    checks: [{ name: 'lint', ran: true, errorCount: 0 }],
    changedFiles: [],
  });
  expect(md).toContain('| lint | 合否不明 |');
  expect(md).not.toContain('| lint | 合格 |');
});
