import { describe, expect, it } from 'vitest';
import { matchesTaskQuery } from './task-id-query';

const task = { id: 1781, title: '変更0件の修正不要を完了できる (2026)' };

describe('matchesTaskQuery', () => {
  it.each([
    ['empty query', '', true],
    ['blank query', '   ', true],
    ['bare id', '1781', true],
    ['hash id', '#1781', true],
    ['id with spaces', '  #1781 ', true],
    ['other id', '#1782', false],
    ['id prefix is not an id match', '#178', false],
    ['title text', '修正不要', true],
    ['title is case-insensitive', 'ABC', false],
    ['number in the title still matches', '2026', true],
    ['unrelated text', 'まったく別', false],
  ])('%s', (_name, query, expected) => {
    expect(matchesTaskQuery(task, query)).toBe(expected);
  });

  it('matches a title case-insensitively', () => {
    expect(matchesTaskQuery({ id: 1, title: 'Fix CI Hang' }, 'ci hang')).toBe(true);
  });
});
