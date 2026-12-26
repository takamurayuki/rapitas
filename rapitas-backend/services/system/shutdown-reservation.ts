/**
 * ShutdownReservation
 *
 * Records, at the moment scheduleShutdownSequence is called, that the shared
 * shutdown is on its way. The sequence itself only starts 300ms later, and
 * orchestrator.isInShutdown() turns true later still, so without this a
 * caller asking "is anything shutting the process down?" in that window got
 * "no" while an exit was already armed.
 * Kept free of the orchestrator and Prisma so callers and tests can read it
 * cheaply. Not responsible for refusing a second schedule — callers decide.
 */

/** The first shutdown scheduled in this process. */
export interface ShutdownReservation {
  /** Log prefix of the path that scheduled it, e.g. '[shutdown]'. */
  prefix: string;
  /** Exit code it will end with (75 = relaunch, 0 = stay down). */
  exitCode: number;
}

// NOTE: Never cleared outside tests. Once a shutdown is scheduled the process
// is going away; the relaunched process starts with a fresh module.
let reservation: ShutdownReservation | null = null;

/**
 * Record that a shutdown has been scheduled. Only the first one is kept: a
 * second schedule still runs (scheduleShutdownSequence has never refused one),
 * and which exit code wins is then a race, so callers that care check
 * isShutdownScheduled() before scheduling.
 *
 * @param prefix - Log prefix of the scheduling path / 予約した経路のログ接頭辞
 * @param exitCode - Exit code it will end with / 終了コード
 */
export function reserveShutdown(prefix: string, exitCode: number): void {
  if (reservation) return;
  reservation = { prefix, exitCode };
}

/**
 * Whether any path has scheduled the shared shutdown in this process.
 *
 * @returns True from the moment of scheduling / 予約済みなら true
 */
export function isShutdownScheduled(): boolean {
  return reservation !== null;
}

/**
 * The first reservation, for logs.
 *
 * @returns The reservation, or null when none / 予約内容（無ければ null）
 */
export function getShutdownReservation(): ShutdownReservation | null {
  return reservation ? { ...reservation } : null;
}

/** Test-only: forget the reservation so each test starts clean. */
export function resetShutdownReservationForTests(): void {
  reservation = null;
}
