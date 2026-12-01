/**
 * task-include
 *
 * The Prisma include for queries that return the full task shape.
 */

/**
 * Common Prisma include for task queries that return the full task shape.
 *
 * NOTE: Exported so sub-modules (task-create-helpers, etc.) can share this without duplication.
 */
export const TASK_FULL_INCLUDE = {
  subtasks: { orderBy: { createdAt: 'asc' as const } },
  theme: true,
  project: true,
  milestone: true,
  taskLabels: { include: { label: true } },
} as const;
