/**
 * entry-point-guidance.test
 *
 * Wording of the four roles' `## 本番の入口` instructions and when each is empty.
 */
import { describe, expect, test } from 'bun:test';
import {
  entryPointReviewSection,
  implementerEntryPointSection,
  plannerEntryPointGuidance,
  withEntryPointCheck,
} from './entry-point-guidance';

const TABLE =
  '## 本番の入口\n| 部品 | 本番の入口 | 確かめるテストの名前 |\n| --- | --- | --- |\n| foo() | POST /x | foo reached via POST /x |\n';
const NA =
  '## 本番の入口\n| 部品 | 本番の入口 | 確かめるテストの名前 |\n| - | - | - |\n| - | 該当なし（docs のみ） | - |\n';

describe('planner guidance', () => {
  test('ja and en both contain column names', () => {
    expect(plannerEntryPointGuidance('ja')).toContain(
      '| 部品 | 本番の入口 | 確かめるテストの名前 |',
    );
    expect(plannerEntryPointGuidance('en')).toContain(
      '| 部品 | 本番の入口 | 確かめるテストの名前 |',
    );
    expect(plannerEntryPointGuidance('ja')).toContain('該当なし（理由）');
    expect(plannerEntryPointGuidance('en')).toContain('production entry point');
  });
});

describe('planner directive: behavior-only changes are not N/A', () => {
  // Each case changes an existing component without a new component or entry.
  const CASES = [
    '既存の料金計算部品の割引条件を変更する（POST ルートは不変）',
    '既存ジョブの対象抽出条件を変更する（スケジューラは不変）',
    '既存の指示生成関数の出力を変更する（ワークフローの入口は不変）',
  ];

  test.each(CASES)('%s still needs a row; N/A is only for no production code', () => {
    for (const lang of ['ja', 'en']) {
      const text = plannerEntryPointGuidance(lang);
      const [before, after] = text.split(lang === 'ja' ? 'と書けるのは' : 'only when the plan');
      // The row duty for existing-component changes comes before the N/A rule.
      expect(before).toContain(
        lang === 'ja'
          ? '既存の部品の振る舞いだけを変える'
          : 'only changes the behavior of an existing component',
      );
      expect(before).toContain(lang === 'ja' ? '行を書く' : 'still needs a row');
      // N/A is limited to plans with no production code component.
      expect(after).toContain(
        lang === 'ja' ? '作りも変えもしない' : 'creates or changes no production code',
      );
      expect(text).not.toContain('既存の入口を変えない計画は');
    }
  });
});

describe('implementer section', () => {
  test('rows plus the entry-point test and RED duty', () => {
    const ja = implementerEntryPointSection(TABLE, 'ja');
    expect(ja).toContain('foo() ← POST /x');
    expect(ja).toContain('入口から呼んで部品の効果が出ることを確かめるテストを書き');
    expect(ja).toContain('RED');
    expect(implementerEntryPointSection(TABLE, 'en')).toContain('for each row');
  });

  test('absent plan returns guidance without throwing', () => {
    for (const p of [null, undefined, '', '# 計画', '## 本番の入口\n本文だけ', NA]) {
      for (const l of ['ja', 'en'])
        expect(implementerEntryPointSection(p, l).length).toBeGreaterThan(20);
    }
    expect(implementerEntryPointSection(null, 'ja')).toContain('最低1つ書いて RED');
  });

  test('guidance is deterministic', () => {
    expect(implementerEntryPointSection(TABLE, 'ja')).toBe(
      implementerEntryPointSection(TABLE, 'ja'),
    );
  });
});

describe('review section', () => {
  test('asks for the test and that it fails without the component', () => {
    const ja = entryPointReviewSection(TABLE, 'ja');
    expect(ja).toContain('部品を外すと落ちる');
    expect(ja).not.toContain('impact: blocking');
    expect(entryPointReviewSection(TABLE, 'en')).toContain('fails when the component is removed');
  });

  test('blocking flag adds the blocking sentence', () => {
    expect(entryPointReviewSection(TABLE, 'ja', true)).toContain('blocking');
    expect(entryPointReviewSection(TABLE, 'en', true)).toContain('blocking finding');
  });

  test('absent, invalid and not-applicable plans add nothing', () => {
    for (const p of [null, '', '# 計画', '## 本番の入口\n本文だけ', NA]) {
      expect(entryPointReviewSection(p, 'ja', true)).toBe('');
    }
  });

  test('verifier check leaves malformed, absent and N/A plans unchanged', () => {
    expect(withEntryPointCheck('I', TABLE, 'ja')).toContain('本番の入口');
    expect(withEntryPointCheck('I', '## 本番の入口\n本文だけ', 'ja')).toBe('I');
    expect(withEntryPointCheck('I', null, 'ja')).toBe('I');
    expect(withEntryPointCheck('I', '## 本番の入口\n本文だけ', 'en')).toBe('I');
    expect(withEntryPointCheck('I', NA, 'en')).toBe('I');
  });
});

describe('the implementer is held to the same unit the review checks', () => {
  // The review checks every row; "at least one test" let a multi-row plan through with one
  // entry covered and bounced it for the others (tasks 1581, 1886, 2026-12-09/10).
  test('a usable table asks for a test per row, in both languages', () => {
    const ja = implementerEntryPointSection(TABLE, 'ja');
    expect(ja).toContain('表の行ごとに');
    expect(ja).not.toContain('最低1つ');
    const en = implementerEntryPointSection(TABLE, 'en');
    expect(en).toContain('for each row');
    expect(en).not.toContain('at least one');
  });
});
