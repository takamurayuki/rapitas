/**
 * boundary-conditions-guidance.test
 *
 * Fixes the wording each role receives about the plan's `## 境界条件` table:
 * how the planner writes it, how the implementer tests row by row, and how the
 * verifier / diff review check that each row has a test.
 */
import { describe, expect, test } from 'bun:test';
import {
  BOUNDARY_VIEWPOINTS,
  boundaryReviewSection,
  implementerBoundarySection,
  plannerBoundaryGuidance,
  withBoundaryCheck,
} from './boundary-conditions-guidance';
import { BOUNDARY_COLUMNS, BOUNDARY_HEADING } from './boundary-conditions-table';

const TABLE = `${BOUNDARY_HEADING}
| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |
| --- | --- | --- |
| 空の入力 | 例外にしない | handles empty input |
| 同時操作 | 該当なし（共有状態なし） | なし |
`;

describe('plannerBoundaryGuidance', () => {
  for (const lang of ['ja', 'en']) {
    test(`planner boundary guidance contains columns viewpoints n/a rule (${lang})`, () => {
      const g = plannerBoundaryGuidance(lang);
      expect(g).toContain(BOUNDARY_HEADING);
      for (const c of BOUNDARY_COLUMNS) expect(g).toContain(c);
      for (const v of BOUNDARY_VIEWPOINTS) expect(g).toContain(lang === 'en' ? v.en : v.ja);
      expect(g).toContain('該当なし');
    });
  }
  test('viewpoints cover empty, limits, concurrency, order, characters, platform, failure', () => {
    const ja = BOUNDARY_VIEWPOINTS.map((v) => v.ja).join('|');
    for (const w of ['空', '上限', '同時', '順序', '全角半角', 'Windows', '時間切れ']) {
      expect(ja).toContain(w);
    }
  });
});

describe('implementerBoundarySection', () => {
  test('lists each row and asks for a test and a RED check per row', () => {
    const s = implementerBoundarySection(TABLE, 'ja');
    expect(s).toContain('空の入力');
    expect(s).toContain('handles empty input');
    expect(s).toContain('RED');
    expect(s).toContain('行ごと');
    expect(s).toContain('表に行を足してから');
  });
  test('does not demand a test for rows marked 該当なし', () => {
    expect(implementerBoundarySection(TABLE, 'ja')).not.toContain('共有状態なし');
  });
  test.each([
    ['absent', null],
    ['absent (empty)', ''],
    ['invalid', `${BOUNDARY_HEADING}\n| 入力や状況 |\n| - |\n| a |`],
    ['not-applicable', `${BOUNDARY_HEADING}\n対象なし（純関数）`],
  ])('implementer prompt notes %s table without throwing', (_n, plan) => {
    for (const lang of ['ja', 'en']) {
      const s = implementerBoundarySection(plan, lang);
      expect(s.length).toBeGreaterThan(0);
      expect(s).toContain(BOUNDARY_HEADING);
    }
  });
  test('absent plan says the table is missing', () => {
    expect(implementerBoundarySection(null, 'ja')).toContain('表が無い');
    expect(implementerBoundarySection(null, 'en')).toContain('no boundary table');
  });
  test('invalid plan says the format is broken', () => {
    expect(implementerBoundarySection(`${BOUNDARY_HEADING}\n本文`, 'ja')).toContain('不正');
  });
});

describe('boundaryReviewSection / withBoundaryCheck', () => {
  test('includes the rows and asks whether each row has a test', () => {
    for (const lang of ['ja', 'en']) {
      const s = boundaryReviewSection(TABLE, lang);
      expect(s).toContain('空の入力');
      expect(s).toContain('handles empty input');
      expect(s).toMatch(lang === 'ja' ? /行ごとにテスト/ : /each row/);
    }
  });
  test('adds nothing without a usable table', () => {
    for (const plan of [
      null,
      '',
      '# x',
      `${BOUNDARY_HEADING}\n対象なし`,
      `${BOUNDARY_HEADING}\n本文`,
    ]) {
      expect(boundaryReviewSection(plan, 'ja')).toBe('');
    }
    for (const plan of [null, '', '# x']) {
      expect(withBoundaryCheck('BASE', plan, 'ja')).toBe('BASE');
    }
    // A section-wide 対象なし is not a table: it is flagged, never accepted.
    expect(
      withBoundaryCheck(
        'BASE',
        `${BOUNDARY_HEADING}
対象なし`,
        'ja',
      ),
    ).toContain('不正');
  });
  test('verifier instruction is extended only when rows exist', () => {
    expect(withBoundaryCheck('BASE', TABLE, 'ja')).toStartWith('BASE');
    expect(withBoundaryCheck('BASE', TABLE, 'ja')).toContain('空の入力');
    expect(withBoundaryCheck('BASE', null, 'en')).toBe('BASE');
  });
  test('a broken table is flagged to the verifier, not silently skipped', () => {
    expect(withBoundaryCheck('BASE', `${BOUNDARY_HEADING}\n本文`, 'ja')).toContain('不正');
  });
  test('tells the reviewer to record the viewpoint of a boundary missing from the table', () => {
    expect(withBoundaryCheck('BASE', TABLE, 'ja')).toContain('観点');
  });
});

describe('implementerBoundarySection when every row is 該当なし', () => {
  const ALL_NA = `${BOUNDARY_HEADING}\n| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |\n| --- | --- | --- |\n| 順序 | 該当なし（無し） | なし |\n`;
  test('a boundary found later must be added to the table first, then tested with RED (ja)', () => {
    const s = implementerBoundarySection(ALL_NA, 'ja');
    expect(s).toContain('表に行を足してから');
    expect(s).toContain('RED');
  });
  test('same duty in English', () => {
    const s = implementerBoundarySection(ALL_NA, 'en');
    expect(s).toContain('add a row to the table first');
    expect(s).toContain('RED');
  });
  test('a heading that only says 対象なし is flagged as a malformed table', () => {
    const s = implementerBoundarySection(`${BOUNDARY_HEADING}\n対象なし（純関数）`, 'ja');
    expect(s).toContain('不正');
  });
});

describe('planner guidance writes the same n/a form the reader accepts', () => {
  test('no section-wide 対象なし escape is offered, in either language', () => {
    for (const lang of ['ja', 'en']) {
      expect(plannerBoundaryGuidance(lang)).not.toContain('対象なし');
    }
  });
  test('both languages tell the planner to write 該当なし with a parenthesised reason', () => {
    expect(plannerBoundaryGuidance('ja')).toContain('該当なし（理由）');
    expect(plannerBoundaryGuidance('en')).toContain('該当なし（reason）');
  });
  test('the form the planner is told to write is read as a n/a row', () => {
    const row = (cell: string) =>
      `${BOUNDARY_HEADING}
| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |
| - | - | - |
| 空 | 空を返す | t |
| 順序 | ${cell} | なし |`;
    for (const cell of ['該当なし（理由）', '該当なし（reason）']) {
      expect(implementerBoundarySection(row(cell), 'ja')).not.toContain('順序');
    }
  });
});
