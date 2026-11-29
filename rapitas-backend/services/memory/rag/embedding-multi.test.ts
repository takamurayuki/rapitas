/**
 * embedding-multi テスト
 *
 * e5 系のモデルにだけ `query: ` / `passage: ` が付き、MiniLM 系の既存の入力は変わらないことを確かめる。
 */
import { describe, expect, test } from 'bun:test';
import { applyEmbeddingPrefix, isE5Model, EVAL_EMBEDDING_MODELS } from './embedding-multi';

describe('applyEmbeddingPrefix', () => {
  test('e5 系は用途に応じて接頭辞を付ける', () => {
    expect(applyEmbeddingPrefix('Xenova/multilingual-e5-small', '質問', 'query')).toBe(
      'query: 質問',
    );
    expect(applyEmbeddingPrefix('Xenova/multilingual-e5-small', '本文', 'passage')).toBe(
      'passage: 本文',
    );
  });

  test('MiniLM 系には何も付けない（既存の索引と同じ入力）', () => {
    expect(applyEmbeddingPrefix('Xenova/all-MiniLM-L6-v2', '質問', 'query')).toBe('質問');
    expect(
      applyEmbeddingPrefix('Xenova/paraphrase-multilingual-MiniLM-L12-v2', '本文', 'passage'),
    ).toBe('本文');
  });

  test('e5 判定は名前の区切りで見る（部分一致で誤判定しない）', () => {
    expect(isE5Model('intfloat/e5-base')).toBe(true);
    expect(isE5Model('Xenova/multilingual-e5-small')).toBe(true);
    expect(isE5Model('some/tree5-model')).toBe(false);
  });

  test('評価対象は現行・e5・多言語 MiniLM の3種', () => {
    expect(EVAL_EMBEDDING_MODELS).toEqual([
      'Xenova/all-MiniLM-L6-v2',
      'Xenova/multilingual-e5-small',
      'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
    ]);
  });
});
