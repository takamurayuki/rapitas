/**
 * verify-claim-criteria.test
 *
 * The `criteria` rows of a `json:verify-claim` block: wrong values, gaps and
 * duplicates are sent back naming the key, and `unmet` forbids a success claim.
 */
import { describe, expect, test } from 'bun:test';
import { judgeCriteria } from './verify-claim-criteria';
import { checkVerifyClaim } from './verify-claim';
import { claimBlock, criterion, job } from '../../tests/helpers/verify-claim-fixtures';

const THREE = ['条件A', '条件B', '条件C'];
const met = (...indexes: number[]) => indexes.map((i) => criterion(i));

/** The rejection message, failing the test when the rows were accepted. */
function rejection(raw: unknown, snapshot: string[] | null = THREE): string {
  // null stands for a job with no record: passing undefined would pick the default.
  const result = judgeCriteria('success', raw, snapshot ?? undefined);
  if (result.kind !== 'rejected') throw new Error(`accepted: ${JSON.stringify(raw)}`);
  expect(result.code).toBe('criteria-invalid');
  return result.message;
}

describe('judgeCriteria', () => {
  test.each([
    ['値が決まった語でない', [...met(1, 2), criterion(3, '達成')], 'criteria[3].status'],
    ['index が抜けている', met(1, 3), 'criteria[2].index'],
    ['index が重複している', met(1, 2, 2, 3), 'criteria[2].index'],
  ])('誤りのキー名を示して差し戻す: %s', (_label, raw, key) => {
    expect(rejection(raw)).toContain(key);
  });

  test('同じ種類の誤りは全件を1つの理由にまとめる', () => {
    const message = rejection([criterion(1, 'ok'), criterion(2), criterion(3, 'ng')]);
    expect(message).toContain('criteria[1].status');
    expect(message).toContain('criteria[3].status');
  });

  test('完了条件0件は省略と空配列を認める', () => {
    for (const raw of [undefined, []]) {
      expect(judgeCriteria('success', raw, [])).toEqual({ kind: 'ok', unmet: [] });
    }
    expect(rejection(met(1), [])).toContain('criteria[1].index');
  });

  test('完了条件があるのに criteria がなければ差し戻す', () => {
    const omitted = rejection(undefined);
    expect(omitted).toContain('criteria は配列が必要');
    expect(omitted).toContain('3 件');
    expect(omitted).toContain('"status":"met"');
    expect(rejection([])).toContain('criteria[1].index');
  });

  test('null と非配列はキー名つきで差し戻す', () => {
    for (const raw of [null, {}, 'met', 1]) {
      expect(rejection(raw)).toContain('criteria は配列が必要');
    }
    expect(rejection(null, null)).toContain('criteria は配列が必要');
    expect(rejection([null])).toContain('criteria の1行目');
    expect(rejection([criterion(1), { index: '2', status: 'met', evidence: '' }])).toContain(
      'criteria の2行目の index は1以上の整数。いまの値: "2"',
    );
    expect(rejection([{ index: 1, status: 'met' }])).toContain('criteria[1].evidence');
    expect(rejection([{ index: 1, status: 'met' }])).toContain('いまの値: なし');
  });

  test('記録のないジョブは省略の理由を残す', () => {
    for (const raw of [undefined, met(1, 2)]) {
      const result = judgeCriteria('success', raw, undefined);
      expect(result).toMatchObject({ kind: 'ok', unmet: [] });
      expect(result.kind === 'ok' && result.note).toContain('件数の照合を省略');
    }
    expect(rejection(met(1, 3), null)).toContain('criteria[2].index');
    expect(judgeCriteria('success', met(1), THREE.slice(0, 1))).toEqual({ kind: 'ok', unmet: [] });
  });

  test('index の下限と上限を検査する', () => {
    expect(rejection([criterion(0), ...met(1, 2, 3)])).toContain('いまの値: 0');
    expect(rejection(met(1, 2, 3, 4))).toContain('criteria[4].index は範囲外');
    expect(rejection(met(1, 2))).toContain('criteria[3].index');
  });

  test('巨大な index で理由が膨らまない', () => {
    const message = rejection([criterion(1e9)], null);
    expect(message).toContain('criteria[10].index');
    expect(message).not.toContain('criteria[11].index');
    expect(message.length).toBeLessThan(600);
  });

  test('行の順序は問わない', () => {
    expect(judgeCriteria('success', met(3, 1, 2), THREE)).toEqual({ kind: 'ok', unmet: [] });
  });

  test('unmet の番号は昇順で記録する', () => {
    const rows = [criterion(3, 'unmet'), criterion(2), criterion(1, 'unmet')];
    expect(judgeCriteria('failure', rows, THREE)).toEqual({ kind: 'ok', unmet: [1, 3] });
  });

  test('unmet があるのに overall=success なら差し戻す', () => {
    const result = judgeCriteria('success', [criterion(1, 'unmet'), ...met(2, 3)], THREE);
    expect(result).toMatchObject({ kind: 'rejected', code: 'criteria-unmet' });
    expect(result.kind === 'rejected' && result.message).toContain('criteria[1].status = unmet');
  });

  test('決まった語以外は受け付けない', () => {
    for (const status of ['MET', 'ｍｅｔ', '達成', '', ' met']) {
      const message = rejection([criterion(1, status), ...met(2, 3)]);
      expect(message).toContain('criteria[1].status');
      expect(message).toContain(`いまの値: ${JSON.stringify(status)}`);
    }
    const long = rejection([criterion(1, 'x'.repeat(500)), ...met(2, 3)]);
    expect(long.length).toBeLessThan(200);
  });

  test('空白だけの理由は認めない', () => {
    for (const evidence of ['', '   ', '　　', '\n\t']) {
      const rows = [criterion(1, 'unverifiable', evidence), ...met(2, 3)];
      expect(rejection(rows)).toContain('criteria[1].evidence は unverifiable の理由が必要');
    }
    const reasoned = [criterion(1, 'unverifiable', '実機がない'), ...met(2, 3)];
    expect(judgeCriteria('success', reasoned, THREE).kind).toBe('ok');
    const empty = [criterion(1, 'met', ''), criterion(2, 'unmet', ''), criterion(3)];
    expect(judgeCriteria('failure', empty, THREE).kind).toBe('ok');
  });

  test('CRLF の申告も照合する', () => {
    const block = claimBlock({ criteria: [criterion(1, '達成')] }).replace(/,/g, ',\n');
    const measured = job({ acceptanceCriteria: ['条件A'] });
    const lf = checkVerifyClaim(block, measured);
    const crlf = checkVerifyClaim(block.replace(/\n/g, '\r\n'), measured);
    expect(crlf).toEqual(lf);
    expect(crlf).toMatchObject({ kind: 'rejected', code: 'criteria-invalid' });
  });
});
