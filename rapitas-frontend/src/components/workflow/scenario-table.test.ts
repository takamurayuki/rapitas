/**
 * scenario-table テスト
 *
 * verify.md の `## 場面の表` を、完了条件 × 確認の場面のマス目に組み直す読み取りを
 * ケースの表で固定する。読み取れない形のときは null を返し、画面は元の表のまま出す。
 */
import { describe, expect, it } from 'vitest';
import { splitScenarioSection, withScenarioTitle } from './scenario-table';

const doc = (table: string) =>
  [
    '# 検証',
    '',
    '## セキュリティ',
    '本文',
    '',
    '## 場面の表',
    '',
    '全6場面を確認しました。',
    '',
    table,
    '',
    '> 補足',
    '',
    '## プレモーテム照合',
    '後ろ',
  ].join('\n');

const TABLE = [
  '| 場面ID | 対象ファイル | 判定 | 根拠 |',
  '| --- | --- | --- | --- |',
  '| AC1-main | `a.ts` | ✅ | 通った |',
  '| AC1-boundary | `a.ts` | ❌ | 閾値ちょうどが落ちる |',
  '| AC1-read_failure | `a.ts` | ➖ | 新しい読み取りなし |',
  '| AC2-main | `b.ts` | ✅ | 通った |',
  '| AC2-ordering | `b.ts` | ✓ | 順序を保つ |',
  '| AC2-duplicate | `b.ts` | × | 二重に登録 |',
].join('\n');

describe('splitScenarioSection', () => {
  it('splits the document around the section and keeps everything else', () => {
    const s = splitScenarioSection(doc(TABLE));
    expect(s).not.toBeNull();
    expect(s!.before).toContain('## セキュリティ');
    expect(s!.before).not.toContain('場面の表');
    expect(s!.intro).toBe('全6場面を確認しました。');
    expect(s!.after).toContain('> 補足');
    expect(s!.after).toContain('## プレモーテム照合');
    expect(s!.tableMarkdown).toBe(TABLE);
  });

  it('reads every row into criterion, perspective, file, verdict and reason', () => {
    const { rows } = splitScenarioSection(doc(TABLE))!;
    expect(rows.map((r) => [r.criterion, r.perspective, r.verdict])).toEqual([
      ['AC1', 'main', 'pass'],
      ['AC1', 'boundary', 'fail'],
      ['AC1', 'read_failure', 'na'],
      ['AC2', 'main', 'pass'],
      ['AC2', 'ordering', 'pass'],
      ['AC2', 'duplicate', 'fail'],
    ]);
    expect(rows[1]).toMatchObject({ file: 'a.ts', reason: '閾値ちょうどが落ちる' });
  });

  it.each([
    ['✅', 'pass'],
    ['✓', 'pass'],
    ['❌', 'fail'],
    ['×', 'fail'],
    ['✗', 'fail'],
    ['➖', 'na'],
    ['-', 'na'],
    ['—', 'na'],
    ['?', 'unknown'],
  ])('verdict %s reads as %s', (mark, verdict) => {
    const t = [
      '| 場面ID | 対象ファイル | 判定 | 根拠 |',
      '| --- | --- | --- | --- |',
      `| AC1-main | a.ts | ${mark} | r |`,
    ].join('\n');
    expect(splitScenarioSection(doc(t))!.rows[0].verdict).toBe(verdict);
  });

  it('reads the columns by name, whatever their order', () => {
    const t = [
      '| 判定 | 根拠 | 場面ID | 対象ファイル |',
      '| --- | --- | --- | --- |',
      '| ❌ | 落ちる | AC3-real_call | `c.ts` |',
    ].join('\n');
    expect(splitScenarioSection(doc(t))!.rows[0]).toMatchObject({
      criterion: 'AC3',
      perspective: 'real_call',
      verdict: 'fail',
      file: 'c.ts',
      reason: '落ちる',
    });
  });

  it.each([
    ['no section at all', '# 検証\n\n## セキュリティ\n本文'],
    ['a section without a table', doc('表はありません')],
    ['a table missing the 判定 column', doc('| 場面ID | 根拠 |\n| --- | --- |\n| AC1-main | r |')],
    [
      'a table whose ids are not 条件-場面',
      doc(
        '| 場面ID | 対象ファイル | 判定 | 根拠 |\n| --- | --- | --- | --- |\n| 自由な文 | a.ts | ✅ | r |',
      ),
    ],
  ])('returns null for %s, so the original table is shown', (_name, md) => {
    expect(splitScenarioSection(md)).toBeNull();
  });
});

describe('withScenarioTitle', () => {
  it('renames the heading for the table of contents when the table is shown as a grid', () => {
    const md = withScenarioTitle(doc(TABLE), '完了条件ごとの確認結果');
    expect(md).toContain('## 完了条件ごとの確認結果');
    expect(md).not.toContain('場面の表');
  });

  it('leaves an unreadable table untouched, matching what is rendered', () => {
    const raw = doc('表はありません');
    expect(withScenarioTitle(raw, '完了条件ごとの確認結果')).toBe(raw);
  });
});
