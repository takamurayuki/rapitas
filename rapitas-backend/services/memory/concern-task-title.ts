/**
 * concern-task-title
 *
 * Builds the title of a task promoted from a concern: the concern's type tag, then its title.
 * Not responsible for choosing the tag or for the rest of the task.
 */

/**
 * Prefixes a concern title with its type tag unless it already starts with that tag.
 * NOTE: Guard-incident concerns are filed already titled "[Security] …", so an
 * unconditional prefix produced "[Security] [Security] …" task titles (1169–2289).
 *
 * @param prefix - Type tag such as `[Security]` / 種類の印
 * @param title - Concern title / 懸念の題名
 * @returns Task title / タスクの題名
 */
export function withTypePrefix(prefix: string, title: string): string {
  const head = title.slice(0, prefix.length);
  const next = title.charAt(prefix.length);
  if (head.toLowerCase() === prefix.toLowerCase() && (next === '' || next === ' ')) return title;
  return `${prefix} ${title}`;
}
