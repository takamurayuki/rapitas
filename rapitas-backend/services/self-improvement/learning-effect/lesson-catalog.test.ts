/**
 * lesson-catalog テスト
 *
 * 受入条件4: 教訓の見出しの抽出、除外、固定の対応表。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { buildCatalog, extractHeadings, supervisorLessonKind } from './lesson-catalog';

const DOC = [
  '# Title',
  '## First',
  '```bash',
  '## not a heading',
  '```',
  '### Second',
  '#### Too deep',
  '## Status',
].join('\n');

describe('extractHeadings', () => {
  it('## と ### だけを読み、コードブロック内は見出しにしない', () => {
    expect(extractHeadings('a.md', DOC).map((h) => h.line)).toEqual([
      '## First',
      '### Second',
      '## Status',
    ]);
  });
});

describe('buildCatalog', () => {
  const files = [{ file: 'a.md', markdown: DOC }];

  it('除外表の見出しは理由つきで分け、対応表に無い見出しは対応不明', () => {
    const catalog = buildCatalog(files, { 'a.md::First': 'ci_failure' }, { 'a.md::Status': '表' });
    expect(catalog.lessons.map((l) => [l.title, l.kind])).toEqual([
      ['First', 'ci_failure'],
      ['Second', null],
    ]);
    expect(catalog.excluded.map((e) => [e.title, e.reason])).toEqual([['Status', '表']]);
  });

  it('対応表の鍵がどの見出しにも当たらなければ例外', () => {
    expect(() => buildCatalog(files, { 'a.md::Renamed': 'ci_failure' }, {})).toThrow('Renamed');
  });

  it('実際の docs/lessons で固定の対応表の鍵がすべて当たる', () => {
    const dir = join(import.meta.dir, '../../../../docs/lessons');
    const real = readdirSync(dir)
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((file) => ({ file, markdown: readFileSync(join(dir, file), 'utf8') }));
    const catalog = buildCatalog(real);
    expect(catalog.lessons.filter((l) => l.kind !== null)).toHaveLength(7);
    expect(catalog.excluded).toHaveLength(5);
  });
});

describe('supervisorLessonKind', () => {
  it('sourceId の slug で引き、無ければ null', () => {
    expect(supervisorLessonKind('supervisor_lesson:freeze-scope-of-sprawling-tasks')).toBe(
      'scope_growth',
    );
    expect(supervisorLessonKind('supervisor_lesson:unknown')).toBeNull();
    expect(supervisorLessonKind(null)).toBeNull();
  });
});
