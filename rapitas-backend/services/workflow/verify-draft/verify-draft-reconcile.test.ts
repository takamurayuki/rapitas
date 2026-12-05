/**
 * verify-draft-reconcile テスト
 *
 * 担当の判断を書き換えず、食い違いは機械結果を理由に出すことを固定する。
 */
import { expect, test } from 'bun:test';
import { parseVerifyCriteria, reconcileCriteria } from './verify-draft-reconcile';

const block = (body: unknown) =>
  '本文\n```json:verify-criteria\n' + JSON.stringify(body) + '\n```\n';
const source = {
  changedFiles: [],
  checks: [
    { name: 'test', ran: true, ok: false, errorCount: 1 },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
    { name: 'runtime', ran: true, ok: false, errorCount: 0, unverifiable: true },
    { name: 'format', ran: true, ok: false, errorCount: 0, notExecuted: true },
  ],
};

test('met × 機械 failed は機械結果を理由に出し、判断は書き換えない', () => {
  const parsed = parseVerifyCriteria(
    block({ version: 1, criteria: [{ index: 1, status: 'met', checks: ['test', 'lint'] }] }),
  );
  if (parsed.kind !== 'ok') throw new Error('parse');
  const before = JSON.stringify(parsed);
  Object.freeze(parsed.criteria[0]);
  const r = reconcileCriteria(parsed, source);
  expect(r.kind).toBe('disagree');
  expect(r.rejectReasons[0].code).toBe('criteria-machine-failed');
  expect(r.rejectReasons[0].message).toContain('完了条件 1');
  expect(r.rejectReasons[0].message).toContain('test');
  expect(r.rejectReasons[0].message).not.toContain('lint');
  expect(JSON.stringify(parsed)).toBe(before);
  expect(parsed.criteria[0].status).toBe('met');
});

test('機械が unverifiable / notExecuted のときは差し戻さない', () => {
  const parsed = parseVerifyCriteria(
    block({ version: 1, criteria: [{ index: 1, status: 'met', checks: ['runtime', 'format'] }] }),
  );
  expect(reconcileCriteria(parsed, source).rejectReasons).toEqual([]);
});

test('unmet / unverifiable の判断は機械が失敗でも差し戻さない', () => {
  const parsed = parseVerifyCriteria(
    block({
      version: 1,
      criteria: [
        { index: 1, status: 'unmet', checks: ['test'] },
        { index: 2, status: 'unverifiable', checks: ['test'] },
      ],
    }),
  );
  expect(reconcileCriteria(parsed, source).kind).toBe('agree');
});

test('checks 省略で全 met かつ失敗検査ありなら all-met 理由を1件出す', () => {
  const parsed = parseVerifyCriteria(
    block({
      version: 1,
      criteria: [
        { index: 1, status: 'met' },
        { index: 2, status: 'met' },
      ],
    }),
  );
  const r = reconcileCriteria(parsed, source);
  expect(r.rejectReasons).toHaveLength(1);
  expect(r.rejectReasons[0].code).toBe('criteria-all-met-but-gate-failed');
});

test('checks 省略でも unmet が混ざれば照合しない', () => {
  const parsed = parseVerifyCriteria(
    block({
      version: 1,
      criteria: [
        { index: 1, status: 'met' },
        { index: 2, status: 'unmet' },
      ],
    }),
  );
  expect(reconcileCriteria(parsed, source).rejectReasons).toEqual([]);
});

test('ブロックなしは none で差し戻さない', () => {
  const parsed = parseVerifyCriteria('## チェックリスト消化状況\n| 1 | ✅ |');
  expect(parsed.kind).toBe('none');
  expect(reconcileCriteria(parsed, source)).toEqual({ kind: 'none', rejectReasons: [], codes: [] });
});

test('壊れた JSON・index 重複・不正な status は理由コードだけ残し差し戻さない', () => {
  const broken = parseVerifyCriteria('```json:verify-criteria\n{oops\n```\n');
  expect(reconcileCriteria(broken, source).codes).toEqual(['criteria-block-malformed']);
  const dup = parseVerifyCriteria(
    block({
      version: 1,
      criteria: [
        { index: 1, status: 'met' },
        { index: 1, status: 'met' },
      ],
    }),
  );
  expect(reconcileCriteria(dup, source)).toEqual({
    kind: 'none',
    rejectReasons: [],
    codes: ['criteria-index-invalid'],
  });
  const bad = parseVerifyCriteria(block({ version: 1, criteria: [{ index: 1, status: 'ok' }] }));
  expect(bad.kind).toBe('malformed');
  expect(
    parseVerifyCriteria(block({ version: 1, criteria: [{ index: 0, status: 'met' }] })).kind,
  ).toBe('malformed');
});

test('criteria が空配列なら全 met 扱いにならず差し戻さない', () => {
  const parsed = parseVerifyCriteria(block({ version: 1, criteria: [] }));
  expect(reconcileCriteria(parsed, source).rejectReasons).toEqual([]);
});

test('複数ブロックは最後の判断だけで一致とせず、不正として記録する', () => {
  const markdown =
    block({ version: 1, criteria: [{ index: 1, status: 'met', checks: ['test'] }] }) +
    block({ version: 1, criteria: [{ index: 2, status: 'unmet', checks: ['lint'] }] });
  const result = reconcileCriteria(parseVerifyCriteria(markdown), source);
  expect(result).toEqual({ kind: 'none', rejectReasons: [], codes: ['criteria-block-malformed'] });
});

test('欠番・先頭番号の欠落を検出し、並び順だけの違いは許す', () => {
  for (const indices of [[1, 3], [2]]) {
    expect(
      parseVerifyCriteria(
        block({ version: 1, criteria: indices.map((index) => ({ index, status: 'met' })) }),
      ),
    ).toEqual({ kind: 'malformed', code: 'criteria-index-invalid' });
  }
  expect(
    parseVerifyCriteria(
      block({ version: 1, criteria: [2, 1].map((index) => ({ index, status: 'unmet' })) }),
    ).kind,
  ).toBe('ok');
});

test('未対応・欠落した version と閉じていないブロックを正常扱いしない', () => {
  for (const version of [2, undefined, '1']) {
    expect(parseVerifyCriteria(block({ version, criteria: [] }))).toEqual({
      kind: 'malformed',
      code: 'criteria-block-malformed',
    });
  }
  expect(parseVerifyCriteria('```json:verify-criteria\n{"version":1}')).toEqual({
    kind: 'malformed',
    code: 'criteria-block-malformed',
  });
});

test('checks 省略と成功検査指定が混在しても全 met と機械失敗の矛盾を検出する', () => {
  const parsed = parseVerifyCriteria(
    block({
      version: 1,
      criteria: [
        { index: 1, status: 'met' },
        { index: 2, status: 'met', checks: ['lint'] },
      ],
    }),
  );
  const before = JSON.stringify(parsed);
  const result = reconcileCriteria(parsed, source);
  expect(result.codes).toEqual(['criteria-all-met-but-gate-failed']);
  expect(result.rejectReasons[0].message).toContain('test');
  expect(JSON.stringify(parsed)).toBe(before);
});
