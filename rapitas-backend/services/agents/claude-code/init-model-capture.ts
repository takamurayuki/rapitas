/**
 * init-model-capture
 *
 * Reads the first stream-json `system/init` line of an alias run and records the
 * official model id the CLI resolved it to. Not responsible for parsing any
 * other output (the output-parser worker does that).
 */
import { createLogger } from '../../../config/logger';
import { isClaudeAlias, recordClaudeAlias } from '../../ai/model-discovery/claude-alias-map';

const log = createLogger('claude-code:init-model');

/** init is the first event; an output this long without it will not carry one. */
const MAX_BUFFER_CHARS = 1_000_000;

/**
 * Create a stdout consumer for one execution.
 *
 * @param requestedModel - Value passed to `--model` / `--model` に渡した値
 * @returns Chunk handler; a no-op unless an alias was requested / chunk の処理関数
 */
export function createInitModelCapture(
  requestedModel: string | null | undefined,
): (chunk: string) => void {
  // Only alias runs teach anything: an official id is just echoed back.
  if (!isClaudeAlias(requestedModel)) return () => {};
  let buffer = '';
  let done = false;

  return (chunk) => {
    if (done) return;
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      let event: { type?: unknown; subtype?: unknown; model?: unknown } | null;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // Plain-text lines are normal on this stream.
      }
      if (event?.type !== 'system' || event.subtype !== 'init') continue;
      done = true;
      buffer = '';
      if (typeof event.model === 'string') {
        // Not awaited: the output stream must not wait for the database.
        void recordClaudeAlias(requestedModel, event.model);
      } else {
        log.warn({ alias: requestedModel }, 'init event carries no model — nothing learned');
      }
      return;
    }
    if (buffer.length > MAX_BUFFER_CHARS) {
      done = true;
      buffer = '';
      log.warn({ alias: requestedModel }, 'no init event within the buffer limit — giving up');
    }
  };
}
