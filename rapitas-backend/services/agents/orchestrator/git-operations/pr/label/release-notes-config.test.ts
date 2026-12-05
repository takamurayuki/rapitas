/**
 * release.yml テスト
 *
 * リリースノートの見出しに絵文字が無いことと、見出しとラベルの対応を固定する。
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const RELEASE_YML = join(import.meta.dir, '../../../../../../../.github/release.yml');

/** Line-based extraction of `title` / `labels` pairs (no YAML dependency). */
function readCategories(): Array<[string, string[]]> {
  const lines = readFileSync(RELEASE_YML, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === 'categories:');
  const categories: Array<[string, string[]]> = [];
  for (const line of lines.slice(start + 1)) {
    const title = line.match(/^\s*- title:\s*(.*)$/);
    if (title) {
      categories.push([title[1]!.trimEnd(), []]);
      continue;
    }
    const label = line.match(/^\s*-\s+'?([^']*?)'?\s*$/);
    if (label) categories.at(-1)?.[1].push(label[1]!);
  }
  return categories;
}

describe('.github/release.yml', () => {
  test('分類の見出し・順序・ラベルの対応が変わっていないこと', () => {
    expect(readCategories()).toEqual([
      ['Breaking Changes', ['breaking-change']],
      ['New Features', ['enhancement']],
      ['Bug Fixes', ['bug']],
      ['Security', ['security']],
      ['Performance', ['performance']],
      ['Refactoring', ['refactor']],
      ['Documentation', ['docs', 'area: docs']],
      ['Tests', ['test']],
      ['CI / Build', ['area: ci', 'chore']],
      ['Dependencies', ['dependencies']],
      ['Other Changes', ['*']],
    ]);
  });

  test('見出しに絵文字が無いこと', () => {
    const titles = readCategories().map(([title]) => title);
    expect(titles.length).toBe(11);
    for (const title of titles) {
      expect(title).not.toMatch(/\p{Extended_Pictographic}|️|‍/u);
    }
  });
});
