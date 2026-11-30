/**
 * embedding-onnx
 *
 * Pins the ONNX WASM runtime to a single thread before an embedding pipeline
 * is built, and verifies the write took effect. Split out of embedding.ts.
 * NOT responsible for loading models.
 */
import { createLogger } from '../../../config/logger';

const log = createLogger('memory:rag:embedding');

/**
 * Pin the ONNX runtime to a single WASM thread before any pipeline is built.
 *
 * Multi-threaded WASM spawns its workers from blob URLs and bootstraps them with
 * `importScripts('blob:…')`. Bun implements that with `readFileSync`, which
 * cannot open a blob URL, so the worker dies with
 * `ENOENT: no such file or directory, open 'blob:…'` — uncaught, inside a
 * worker, taking the backend process with it. That crash was the origin of all
 * three backend outages on 2026-08-27, one of which went unnoticed for 75
 * minutes.
 *
 * Single-threaded embedding is slower. It is also the only kind that survives,
 * and embedding is a background enrichment — the API serving every screen is
 * not.
 *
 * Written defensively: the config object is created empty by the library and
 * its shape is not part of any contract we control. Because that contract can
 * silently drift (a future @xenova/transformers version renaming or freezing
 * this object), the write is read back rather than trusted — see
 * {@link initPipeline}, which refuses in-process loading unless this returns
 * true.
 *
 * @returns True when single-threaded pinning was verified in place. / スレッド固定を検証できたか
 */
export function configureOnnxRuntime(mod: unknown): boolean {
  try {
    const wasm = (mod as { env?: { backends?: { onnx?: { wasm?: Record<string, unknown> } } } })
      ?.env?.backends?.onnx?.wasm;
    if (!wasm) {
      log.warn('ONNX WASM config surface not found — refusing in-process embedding');
      return false;
    }
    wasm.numThreads = 1;
    // `proxy` moves inference into a worker of its own — same blob path.
    wasm.proxy = false;
    const pinned = wasm.numThreads === 1 && wasm.proxy === false;
    if (pinned) {
      log.info('ONNX runtime pinned to a single WASM thread (no blob workers)');
    } else {
      log.warn(
        { numThreads: wasm.numThreads, proxy: wasm.proxy },
        'ONNX thread pinning did not take effect — refusing in-process embedding',
      );
    }
    return pinned;
  } catch (err) {
    log.warn({ err }, 'Could not pin ONNX thread count — refusing in-process embedding');
    return false;
  }
}
