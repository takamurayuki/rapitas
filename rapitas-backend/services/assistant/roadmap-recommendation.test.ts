/**
 * roadmap-recommendation.test
 *
 * A recommendation the screen cannot find among the choices is not shown as
 * one, so it is either rewritten to the choice it plainly means or dropped.
 * Asserted through `resolveQuestions`, with `toStrictEqual` so that a key left
 * behind as `undefined` fails too.
 */
import { describe, expect, test } from 'bun:test';
import { resolveQuestions } from './roadmap-resolve';

const QUESTION = '過去問の経験はありますか';
const SOLVED = '応用情報の過去問を解いたことがある';
const OPTIONS = [SOLVED, '解いたことがない'];
const REASON = '出発点がわかるためです';

const resolve = (recommended: string | undefined, options: string[] = OPTIONS) =>
  resolveQuestions([{ question: QUESTION, options, recommended, recommendedReason: REASON }])[0];

const kept = (recommended: string, options: string[] = OPTIONS) => ({
  question: QUESTION,
  options,
  recommended,
  recommendedReason: REASON,
});

const dropped = (options: string[] = OPTIONS) => ({ question: QUESTION, options });

describe('the recommendation against the choices', () => {
  test('keeps one that is a choice word for word', () => {
    expect(resolve(SOLVED)).toStrictEqual(kept(SOLVED));
  });

  // A particle can change the meaning, so it is never repaired.
  test('drops one that differs by a particle, with its reason', () => {
    expect(resolve('応用情報の過去問は解いたことがある')).toStrictEqual(dropped());
  });

  test('rewrites one that differs only by spaces and punctuation', () => {
    expect(resolve('応用情報の過去問を、解いたことがある。')).toStrictEqual(kept(SOLVED));
  });

  test('drops one that matches no choice, with its reason', () => {
    expect(resolve('参考書を読んだ')).toStrictEqual(dropped());
  });
});

describe('boundaries', () => {
  test('drops a reason that arrives without a recommendation', () => {
    expect(resolve(undefined)).toStrictEqual(dropped());
  });

  test('does not match on punctuation alone', () => {
    const options = ['、', 'ある'];
    expect(resolve('。', options)).toStrictEqual(dropped(options));
  });

  test('ignores an option beyond the fourth', () => {
    expect(resolve('e', ['a', 'b', 'c', 'd', 'e'])).toStrictEqual(dropped(['a', 'b', 'c', 'd']));
  });

  test('matches text cut at the option limit', () => {
    const long = (mark: string) => `${'あ'.repeat(40)}${mark}${'い'.repeat(50)}`;
    const cut = long('、').slice(0, 80);
    const options = [cut, 'ない'];
    expect(resolve(long('、'), [long('、'), 'ない'])).toStrictEqual(kept(cut, options));
    expect(resolve(long('，'), [long('、'), 'ない'])).toStrictEqual(kept(cut, options));
  });

  test('drops an ambiguous match but keeps an exact one', () => {
    const options = ['毎日、解く', '毎日解く。'];
    expect(resolve('毎日解く', options)).toStrictEqual(dropped(options));
    expect(resolve('毎日解く。', options)).toStrictEqual(kept('毎日解く。', options));
  });

  test('repairs full-width spacing and punctuation', () => {
    expect(resolve('応用情報の過去問を　解いたことがある！？')).toStrictEqual(kept(SOLVED));
  });

  test('keeps a decimal point between digits', () => {
    for (const [recommended, choice] of [
      ['1.5時間', '15時間'],
      ['15時間', '1. 5時間'],
      ['１．５時間', '１５時間'],
    ]) {
      const options = [choice, 'ない'];
      expect(resolve(recommended, options)).toStrictEqual(dropped(options));
    }
  });

  test('does not repair a bracket difference', () => {
    expect(resolve('応用情報の過去問を解いたことがある（一部）')).toStrictEqual(dropped());
    const options = ['過去問（午前）', 'ない'];
    expect(resolve('過去問午前', options)).toStrictEqual(dropped(options));
  });
});
