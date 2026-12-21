/**
 * RoadmapGoalRule
 *
 * Decides when a roadmap that the model filed under "no project" becomes a
 * goal (a new Project) anyway. Shared by the draft and the commit so both
 * halves agree on one answer.
 *
 * Reads only the placement kind and the step count — never the goal or reason
 * text. Not responsible for creating the project; see `roadmap-commit.ts`.
 */
import { asText, MAX_TITLE } from './roadmap-resolve';

/**
 * Fewest steps for which a roadmap is a goal rather than a one-off request.
 *
 * Measured 2026-12-21: all 5 `roadmap.commit` actions had projectId null, even
 * for dated goals like "転職する (2027年3月まで)", so Project, Milestone and
 * GoalReflection stayed at 0 rows and the goal screens were never used.
 */
export const GOAL_MIN_STEPS = 3;

interface PlacementLike {
  kind: 'existing' | 'new' | 'none';
  reason?: string;
}

/**
 * Turn a `none` project choice into `new` when the plan has enough steps.
 *
 * @param choice - The project choice as drafted or approved / 下書きまたは承認された配置
 * @param goal - The plan's goal, used as the new project's name / ゴール名
 * @param stepCount - How many steps will actually be created / 作られる手順の数
 * @returns `new` for none with enough steps, otherwise the input unchanged / 変換結果
 */
export function promoteNoneToGoal<T extends PlacementLike>(
  choice: T,
  goal: string,
  stepCount: number,
): T | { kind: 'new'; name: string; reason: string } {
  if (choice.kind !== 'none' || stepCount < GOAL_MIN_STEPS) return choice;
  return { kind: 'new', name: asText(goal, MAX_TITLE) ?? '', reason: choice.reason ?? '' };
}
