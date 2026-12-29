/**
 * concern-dedup-hash
 *
 * The contentHash of a concern filed with a dedupKey, shared by the filing path
 * and by readers that must recognize the key a stored concern was filed under.
 */
import { createHash } from 'crypto';

/**
 * Hash stored as `contentHash` for a dedupKey.
 *
 * @param dedupKey - Stable identity of the concern / 懸念の固定キー
 * @returns Hex SHA-256 / 16進のSHA-256
 */
export function dedupContentHash(dedupKey: string): string {
  return createHash('sha256').update(`concern-dedup:${dedupKey}`).digest('hex');
}
