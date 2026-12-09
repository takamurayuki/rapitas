/**
 * Delivery decided
 *
 * In-process memory of the publications running now, each with its own id and
 * the delivery decided for it, so the state can say committing while one runs
 * and one publication's end never erases another's. Not responsible for the
 * settle record, which carries the delivery after the publication ends.
 */
import { randomUUID } from 'node:crypto';
import type { LandingMode } from './delivery-table';

interface Live {
  mode: LandingMode | null;
  seq: number;
}

const live = new Map<number, Map<string, Live>>();
let sequence = 0;

/**
 * @param taskId - Task id / タスクID
 * @returns A new publication id, registered as live with no delivery yet / 公開番号
 */
export function beginPublication(taskId: number): string {
  const publicationId = randomUUID();
  const mine = live.get(taskId) ?? new Map<string, Live>();
  live.set(taskId, mine.set(publicationId, { mode: null, seq: ++sequence }));
  return publicationId;
}

/**
 * @param taskId - Task id / タスクID
 * @param publicationId - Id from beginPublication / 公開番号
 * @param mode - Delivery decided for that publication / 届け方
 */
export function decidePublicationMode(
  taskId: number,
  publicationId: string,
  mode: LandingMode,
): void {
  const entry = live.get(taskId)?.get(publicationId);
  if (entry) entry.mode = mode;
}

/**
 * @param taskId - Task id / タスクID
 * @returns The newest live publication of the task, or undefined / 最新の公開
 */
export function readDeliveryDecided(
  taskId: number,
): { publicationId: string; mode: LandingMode | null } | undefined {
  let best: { publicationId: string; mode: LandingMode | null; seq: number } | undefined;
  for (const [publicationId, entry] of live.get(taskId) ?? []) {
    if (!best || entry.seq > best.seq) best = { publicationId, ...entry };
  }
  return best && { publicationId: best.publicationId, mode: best.mode };
}

/**
 * Forget one publication; any other publication of the task stays.
 *
 * @param taskId - Task id / タスクID
 * @param publicationId - The id this caller began / 自分の公開番号
 */
export function clearDeliveryDecided(taskId: number, publicationId: string): void {
  const mine = live.get(taskId);
  if (!mine) return;
  mine.delete(publicationId);
  if (mine.size === 0) live.delete(taskId);
}

/** Forget everything (tests only). */
export function resetDeliveryDecided(): void {
  live.clear();
}
