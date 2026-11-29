/**
 * OperateProposal
 *
 * The supervisor's common operations — add a dependency, free a slot, stop a
 * task — read from a sentence into the confirmation card's contents: what is
 * there now, what changes, and what is lost.
 *
 * Changes nothing. Each of these is a person's act through the routes the
 * task screen already uses; the screen sends it after the person confirms.
 * A priority change is not here: it is the existing `change` destination.
 */
// NOTE: 1600 (枠の手放し) is not merged. Freeing a slot here only cancels the
// queue item, so a still-held task can be picked again; replace with 1600
// when merged.
import { HOLD_LOOKBACK_MS, OVERLAP_EVENTS, describeHolds, holdLine } from './status-hold';
import { classifyByRule, type OperateKind } from './status-intent';
import type { OpenPrerequisite, StatusSource } from './status-source';

/** What stopping a task takes away, in the order the card lists it. */
export type StopLoss =
  | 'uncommittedChanges'
  | 'worktree'
  | 'statusToTodo'
  | 'queueItems'
  | 'themeAutoRun';

export type OperateDraft =
  | {
      kind: 'dependency';
      taskId: number;
      title: string;
      current: OpenPrerequisite[];
      adding: OpenPrerequisite[];
      /** Requested ids with no task behind them. / 存在しないID */
      missing: number[];
    }
  | {
      kind: 'free-slot';
      taskId: number;
      title: string;
      holds: string[];
      queued: boolean;
      warning?: 'notHeld';
    }
  | { kind: 'stop'; taskId: number; title: string; status: string; losses: StopLoss[] }
  | { kind: 'needsTask'; operation: OperateKind | null }
  | { kind: 'notFound'; taskId: number };

/**
 * Propose an operation for the confirmation card.
 *
 * @param source - Where to read from / 読み取り元
 * @param input - The sentence / 発話
 * @returns What the card shows; nothing is changed / カードの内容（変更はしない）
 */
export async function proposeOperation(
  source: StatusSource,
  input: { text: string },
): Promise<OperateDraft> {
  const rule = classifyByRule(input.text);
  if (rule?.intent !== 'operate') return { kind: 'needsTask', operation: null };
  if (rule.taskId === null) return { kind: 'needsTask', operation: rule.kind };

  const task = (await source.getTasks([rule.taskId]))[0];
  if (!task) return { kind: 'notFound', taskId: rule.taskId };

  if (rule.kind === 'dependency') {
    const current = await source.listPrerequisites(task.id);
    const requested = rule.dependsOn.filter(
      (id) => id !== task.id && !current.some((c) => c.id === id),
    );
    const found = await source.getTasks(requested);
    return {
      kind: 'dependency',
      taskId: task.id,
      title: task.title,
      current,
      adding: found.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      missing: requested.filter((id) => !found.some((t) => t.id === id)),
    };
  }

  if (rule.kind === 'free-slot') {
    const events = await source
      .readCycleEvents(new Date(source.now().getTime() - HOLD_LOOKBACK_MS), OVERLAP_EVENTS)
      .catch(() => null);
    const report = await describeHolds(source, task, events);
    const holds = report.reasons.map(holdLine);
    return {
      kind: 'free-slot',
      taskId: task.id,
      title: task.title,
      holds,
      queued: await source.hasActiveQueueItem(task.id),
      ...(holds.length === 0 ? { warning: 'notHeld' as const } : {}),
    };
  }

  const themes = await source.listActiveThemes();
  const holdsSlot = themes.some((t) => t.currentTaskId === task.id);
  const losses: StopLoss[] = ['uncommittedChanges', 'worktree', 'statusToTodo', 'queueItems'];
  // The stop route halts the theme's auto-run only when it is driving this task.
  if (holdsSlot) losses.push('themeAutoRun');
  return { kind: 'stop', taskId: task.id, title: task.title, status: task.status, losses };
}
