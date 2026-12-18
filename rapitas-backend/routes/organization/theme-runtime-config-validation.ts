/**
 * theme-runtime-config-validation
 *
 * Rejects a broken runtimeConfigJson before themes.ts persists it.
 * Not responsible for the config shape itself (runtime-config.ts).
 */
import { ValidationError } from '../../middleware/error-handler';
import { parseRuntimeConfig } from '../../services/agents/verification/runtime-smoke/runtime-config';

/**
 * Validate a runtimeConfigJson value before it's persisted — a broken value
 * would otherwise silently fail later, at preview/verify time, far from
 * where the mistake was made.
 *
 * @param runtimeConfigJson - Raw JSON string from the request body, or undefined/empty to skip. / リクエストの生JSON文字列
 * @throws {ValidationError} When the JSON is malformed or fails shape validation. / 不正な場合
 */
export function validateRuntimeConfigJsonOrThrow(
  runtimeConfigJson: string | null | undefined,
): void {
  if (!runtimeConfigJson || !runtimeConfigJson.trim()) return; // absent/empty = not opted in (or clearing it)
  const { error } = parseRuntimeConfig(runtimeConfigJson);
  if (error) {
    throw new ValidationError(`runtimeConfigJson が不正です: ${error}`);
  }
}
