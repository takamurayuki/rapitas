/**
 * embedding-multi
 *
 * Model-aware embedding helpers: the e5 `query: ` / `passage: ` prefix rule and
 * an embedder bound to an explicit model name, so candidate models can be
 * evaluated side by side without touching the production pipeline or index.
 * NOT responsible for the production model choice (embedding.ts).
 */

/** What a text is embedded for. e5 models are trained with distinct prefixes. */
export type EmbeddingPurpose = 'query' | 'passage';

/** Models compared by scripts/knowledge-recall-eval.ts (all 384-dim). */
export const EVAL_EMBEDDING_MODELS = [
  'Xenova/all-MiniLM-L6-v2',
  'Xenova/multilingual-e5-small',
  'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
] as const;

/**
 * Whether a model belongs to the e5 family (needs query/passage prefixes).
 *
 * @param model - Model id. / モデル名
 * @returns True for e5 models. / e5 系か
 */
export function isE5Model(model: string): boolean {
  return /(^|[/\-_])e5([\-_]|$)/i.test(model);
}

/**
 * Prefix a text the way the model expects.
 *
 * NOTE: e5 models expect `query: ` / `passage: ` (model card convention, not
 * verifiable from code). Other models get the text unchanged so the existing
 * MiniLM index keeps matching byte-for-byte.
 *
 * @param model - Model id. / モデル名
 * @param text - Raw text. / 元の文
 * @param purpose - query or passage. / 用途
 * @returns Text to embed. / 埋め込む文
 */
export function applyEmbeddingPrefix(
  model: string,
  text: string,
  purpose: EmbeddingPurpose,
): string {
  return isE5Model(model) ? `${purpose}: ${text}` : text;
}

type ModelPipeline = (
  text: string,
  options: { pooling: string; normalize: boolean },
) => Promise<{ data: Float32Array }>;

/**
 * Build an embedder bound to one model (in-process, single WASM thread).
 *
 * @param model - Model id to load. / 読み込むモデル
 * @param deps - Optional module loader (tests). / モジュールの読み込み
 * @returns Function embedding a text for a purpose. / 埋め込み関数
 * @throws {Error} When the model or the ONNX config cannot be loaded. / 読み込み失敗時
 */
export async function createModelEmbedder(
  model: string,
  deps: { loadModule?: () => Promise<unknown> } = {},
): Promise<(text: string, purpose: EmbeddingPurpose) => Promise<number[]>> {
  // NOTE: the loader is injectable so the evaluation path (factory → pipeline
  // → prefix) is tested without downloading a model (M1).
  const load = deps.loadModule ?? (() => import('@xenova/transformers'));
  const mod = (await load()) as {
    pipeline: (task: string, model: string) => Promise<unknown>;
    env?: { backends?: { onnx?: { wasm?: Record<string, unknown> } } };
  };
  const wasm = mod.env?.backends?.onnx?.wasm;
  // NOTE: same single-thread pinning as embedding.ts — multi-threaded WASM
  // spawns blob-URL workers Bun cannot open, which crashes the process.
  if (!wasm) throw new Error('ONNX WASM config surface not found');
  wasm.numThreads = 1;
  wasm.proxy = false;
  const pipe = (await mod.pipeline('feature-extraction', model)) as ModelPipeline;
  return async (text, purpose) => {
    const out = await pipe(applyEmbeddingPrefix(model, text, purpose), {
      pooling: 'mean',
      normalize: true,
    });
    return Array.from(out.data);
  };
}
