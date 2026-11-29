/**
 * jury-completion-seats
 *
 * Copies the seats of the review that decided a jury gate into the shape the
 * gate's completion record stores (seatId / role / verdict only), so the
 * below-tier relief (task 1589) reads the seats of exactly that run instead of
 * guessing which `adversarial_review` event belongs to it. Not responsible for
 * writing the record (verify-jury-completion.ts).
 *
 * NOTE: A separate module on purpose — adding a runtime export to
 * verify-jury-completion.ts would break every test that mock.module()s it.
 */
import type { CompletionSeat } from './verify-jury-completion';

/**
 * The seats of a review, reduced to what the completion record keeps.
 * Elements without a string seatId / role / verdict are dropped.
 *
 * @param seats - `seats` of the deciding DiffReviewResult (any shape) / 判定を決めた審査の席
 * @returns The reduced seats, or undefined when `seats` is not an array / 縮めた席（配列でなければ undefined）
 */
export function completionSeats(seats: unknown): CompletionSeat[] | undefined {
  if (!Array.isArray(seats)) return undefined;
  const out: CompletionSeat[] = [];
  for (const s of seats) {
    const seat = s as { seatId?: unknown; role?: unknown; verdict?: unknown } | null;
    if (
      typeof seat?.seatId === 'string' &&
      typeof seat.role === 'string' &&
      typeof seat.verdict === 'string'
    ) {
      out.push({ seatId: seat.seatId, role: seat.role, verdict: seat.verdict });
    }
  }
  return out;
}
