/**
 * task-id-query
 *
 * Lets a list search find a task by its ID ("1781" or "#1781") as well as by
 * its title. Not responsible for any other filter condition.
 */

const TASK_ID_QUERY = /^#?(\d+)$/;

/**
 * Whether a task matches a search query by ID or by title.
 *
 * A query that is only a number (optionally prefixed with "#") also matches the
 * task with that exact ID, so "#17" finds task 17 without matching 170 or 1781.
 * The title match is unchanged, so "2026" still finds titles containing 2026.
 *
 * @param task - The task's id and title / タスクの ID とタイトル
 * @param query - The raw search text / 検索文字列
 * @returns True when the query is empty or matches / 空か一致すれば true
 */
export function matchesTaskQuery(task: { id: number; title: string }, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const idMatch = TASK_ID_QUERY.exec(trimmed);
  if (idMatch && Number(idMatch[1]) === task.id) return true;
  return task.title.toLowerCase().includes(trimmed.toLowerCase());
}
