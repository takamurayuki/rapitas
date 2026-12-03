/**
 * shadow-pre-answer.test
 *
 * Which question.md text counts as "before the answer", and why a pause's text
 * is unreadable. Pure; no DB, no model.
 */
import { describe, expect, test } from 'bun:test';
import { locatePreAnswer, type PreAnswerInput } from './shadow-pre-answer';

const at = (s: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + s * 1000);
const v = (s: number, content: string) => ({ content, archivedAt: at(s) });
const FENCE = '```';
const block = `${FENCE}json:options\n{"questions":[{"id":"Q1","summary":"s","options":[{"key":"A","label":"a"}]}]}\n${FENCE}`;
const Q = `# 質問\n\n${block}`;
const ANSWERED = `${Q}\n\n## 回答\nA`;

const locate = (over: Partial<PreAnswerInput>) =>
  locatePreAnswer({
    versions: [],
    current: Q,
    pausedAt: at(10),
    firstAnswerAt: at(20),
    hasNextPause: false,
    ...over,
  });

describe('the text in effect when the pause was made', () => {
  test('two versions after the pause (intake): the first one', () => {
    expect(locate({ versions: [v(19, Q), v(20, ANSWERED)], current: null })).toEqual({
      content: Q,
    });
  });

  test('no later version and no next pause: the current file', () => {
    expect(locate({})).toEqual({ content: Q });
  });

  test('a version from before the pause is not used', () => {
    expect(locate({ versions: [v(5, '# 前の質問')] })).toEqual({ content: Q });
  });

  test('a version archived exactly at the pause time counts as before it', () => {
    expect(locate({ versions: [v(10, '# 前の質問')] })).toEqual({ content: Q });
  });

  test('with a next pause the later version is used, not the next question', () => {
    expect(locate({ versions: [v(20, Q)], current: '# 次の質問', hasNextPause: true })).toEqual({
      content: Q,
    });
  });

  test('a free-text question without an options block is readable', () => {
    expect(locate({ current: '# 質問\n何を良くしたいですか' })).toEqual({
      content: '# 質問\n何を良くしたいですか',
    });
  });

  test('a version archived after the first answer is not checked for a rewrite', () => {
    expect(locate({ versions: [v(20, Q), v(40, '# 別物')], current: null })).toEqual({
      content: Q,
    });
  });
});

describe('unreadable', () => {
  test.each<[string, Partial<PreAnswerInput>, string]>([
    [
      'two versions at the same time',
      { versions: [v(20, Q), v(20, ANSWERED)] },
      'ambiguous_version',
    ],
    ['no version and no current file', { current: null }, 'no_version'],
    ['a next pause with no later version', { hasNextPause: true }, 'no_version'],
    ['a blank text', { current: ' \n ' }, 'empty'],
    ['an answer heading', { current: ANSWERED }, 'answer_included'],
    ['a labelled answer heading', { current: `${Q}\n\n## 回答（代理）\nA` }, 'answer_included'],
    ['an unclosed fence', { current: `# 質問\n${FENCE}json:options\n{` }, 'broken_options'],
    ['broken JSON', { current: `${FENCE}json:options\n{oops}\n${FENCE}` }, 'broken_options'],
    [
      'rewritten during the stop (current)',
      { versions: [v(15, Q)], current: '# 書き直し' },
      'question_replaced',
    ],
    [
      'rewritten during the stop (versions)',
      { versions: [v(15, Q), v(20, '# 書き直し')], current: null },
      'question_replaced',
    ],
  ])('%s', (_name, over, error) => {
    expect(locate(over)).toEqual({ error });
  });
});
