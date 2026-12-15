/**
 * Helper function to get labels as array (supports both SQLite/PostgreSQL)
 * Stored as JSON string in SQLite, as array in PostgreSQL
 */
export function getLabelsArray(labels: unknown): string[] {
  if (!labels) return [];

  // String case (SQLite JSON)
  if (typeof labels === 'string') {
    try {
      const parsed = JSON.parse(labels);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  // Array case
  if (Array.isArray(labels)) {
    return labels.filter((l): l is string => typeof l === 'string');
  }

  return [];
}

/**
 * Check if labels exist
 */
export function hasLabels(labels: unknown): boolean {
  return getLabelsArray(labels).length > 0;
}

/**
 * Label the supervisor puts on a task to run it first.
 * NOTE: Must match SUPERVISOR_PICK_LABEL in the backend's auto-run/supervisor-pick.ts.
 */
export const SUPERVISOR_PICK_LABEL = 'supervisor-pick';

/**
 * Whether the labels carry the supervisor pick.
 *
 * @param labels - Task.labels as stored (JSON string or array). / 保存されたラベル
 * @returns True when the pick is present. / 指名があれば true
 */
export function isSupervisorPick(labels: unknown): boolean {
  return getLabelsArray(labels).includes(SUPERVISOR_PICK_LABEL);
}

/**
 * Labels without the system-owned pick, for counts and chips shown as the user's labels.
 *
 * @param labels - Task.labels as stored (JSON string or array). / 保存されたラベル
 * @returns Labels other than the supervisor pick. / 指名を除いたラベル
 */
export function getUserLabels(labels: unknown): string[] {
  return getLabelsArray(labels).filter((l) => l !== SUPERVISOR_PICK_LABEL);
}
