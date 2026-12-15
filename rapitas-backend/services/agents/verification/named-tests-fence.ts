/**
 * named-tests-fence
 *
 * Removes machine-readable `json:` fences from a plan body before it is scanned
 * for test names. Not responsible for reading the declarations themselves
 * (plan-deviation/declaration-parser.ts does that).
 */

/**
 * A closed fence whose info string starts with `json:`. No body line may start with
 * a fence, so an unclosed opener never pairs with a later block's closer.
 */
const JSON_FENCE_RE = /^```json:[^\n]*\n((?:(?!```)[^\n]*\n)*)```[ \t]*\r?$/gm;

/** Trailing commas are tolerated, as the plan-declaration parser tolerates them. */
function isReadableJson(text: string): boolean {
  try {
    JSON.parse(text.replace(/,(\s*[}\]])/g, '$1'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Blanks out the `json:` fences that hold readable JSON; all other text is unchanged.
 * A JSON line is one word, so a test path inside it was rejected as an unsafe name
 * and failed the whole check (task 1833).
 *
 * NOTE: deliberately narrow. Dropping other fences, or unreadable ones, would let a
 * failing test be hidden from the check just by writing its name inside a fence.
 *
 * @param body - Plan body or criterion / 計画本文や完了条件
 * @returns The text to scan / 走査する本文
 */
export function stripMachineReadableFences(body: string): string {
  return body.replace(JSON_FENCE_RE, (fence, json: string) => (isReadableJson(json) ? '' : fence));
}
