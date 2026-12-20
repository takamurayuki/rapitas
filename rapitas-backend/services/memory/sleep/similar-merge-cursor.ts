/**
 * similar-merge-cursor
 *
 * The position the nightly merge records so the next run continues where this
 * one stopped, and the check that turns a stored value back into it. Not
 * responsible for reading or writing the record.
 */

/** Where the last run stopped inside one pass over the candidates. */
export interface MergeCursor {
  /** `workspaceId|themeId|model` of the last examined seed. */
  group: string;
  /** Last examined seed of that group. */
  seedId: number;
  /** Highest candidate id when the pass began; newer seeds wait for the next pass. */
  maxId: number;
  /** Ids of that group put in a cluster but not merged, so they are not re-used. */
  heldIds: number[];
}

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/**
 * Validate a stored cursor.
 *
 * @param value - Parsed payload field. / 記録された値
 * @returns The cursor, or null (start from the head) when anything is off. / 位置
 */
export function parseMergeCursor(value: unknown): MergeCursor | null {
  if (typeof value !== 'object' || value === null) return null;
  const { group, seedId, maxId, heldIds } = value as Record<string, unknown>;
  if (typeof group !== 'string' || group === '' || !isId(seedId) || !isId(maxId)) return null;
  if (!Array.isArray(heldIds) || !heldIds.every(isId)) return null;
  return { group, seedId, maxId, heldIds };
}
