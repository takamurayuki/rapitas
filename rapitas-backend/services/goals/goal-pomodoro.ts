/**
 * goal-pomodoro
 *
 * Which pomodoros count as a goal's study time, shared by the study summary and
 * the stall notice so the two cannot drift apart. Scoping to a goal is the
 * caller's query.
 */

/**
 * Prisma filter for a counted session. `status` is required because a cancelled
 * session also carries completedAt.
 */
export const COUNTED_POMODORO_WHERE = {
  type: 'work',
  status: 'completed',
  completedAt: { not: null },
} as const;
