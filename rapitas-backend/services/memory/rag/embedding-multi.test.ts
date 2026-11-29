/**
 * embedding-multi テスト
 *
 * e5 系のモデルにだけ `query: ` / `passage: ` が付き、MiniLM 系の既存の入力は変わらないことを確かめる。
 */
import { describe, expect, test } from 'bun:test';
import {
  applyEmbeddingPrefix,
  createModelEmbedder,
  isE5Model,
  EVAL_EMBEDDING_MODELS,
} from './embedding-multi';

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

describe('createModelEmbedder（task 1606 M1）', () => {
  const fakeModule = (seen: string[], models: string[]) => ({
    env: { backends: { onnx: { wasm: {} as Record<string, unknown> } } },
    pipeline: async (_task: string, model: string) => {
      models.push(model);
      return async (text: string) => {
        seen.push(text);
        return { data: new Float32Array([1, 2, 3]) };
      };
    },
  });

  test('指定したモデルで生成し、e5 には用途の接頭辞を1回だけ付ける', async () => {
    const seen: string[] = [];
    const models: string[] = [];
    const embed = await createModelEmbedder('Xenova/multilingual-e5-small', {
      loadModule: async () => fakeModule(seen, models),
    });
    expect(await embed('質問', 'query')).toEqual([1, 2, 3]);
    await embed('本文', 'passage');
    expect(models).toEqual(['Xenova/multilingual-e5-small']);
    expect(seen).toEqual(['query: 質問', 'passage: 本文']);
  });

  test('ONNX の設定が見つからなければ失敗を明示する（別モデルで成功扱いにしない）', async () => {
    await expect(
      createModelEmbedder('Xenova/all-MiniLM-L6-v2', {
        loadModule: async () => ({ pipeline: async () => async () => ({ data: [] }) }),
      }),
    ).rejects.toThrow('ONNX');
  });
});
