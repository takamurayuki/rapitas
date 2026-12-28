/**
 * app-metrics-goals
 *
 * Goal metrics (1-3): milestones reached in time, stalls that resumed and weeks
 * with a study result. Not responsible for the operation metrics.
 */
import { DAY_MS, WEEK_MS, weekKey } from '../reporting/bounce-weekly/week-window';
import {
  inRange,
  ratio,
  type AppMetricsDb,
  type GoalMetrics,
  type Ratio,
  type WeekWindow,
} from './app-metrics-shared';

/** Quiet time after which a goal counts as stalled. */
const STALL_MS = 7 * DAY_MS;
/** A stall counts as resumed when the next activity comes within this. */
const RESUME_MS = 14 * DAY_MS;
/** How far before weekEnd a counted stall may start. */
const STALL_WINDOW_MS = 42 * DAY_MS;
const MILESTONE_WINDOW_MS = 28 * DAY_MS;
const STUDY_WEEKS = 4;

interface DueMilestone {
  dueDate: Date | null;
  reachedAt: Date | null;
  evidence: string | null;
}

interface GoalRows {
  milestones: DueMilestone[];
  /** Activity times per goal, ascending. */
  activities: number[][];
  studyTimes: Date[];
}

/** Whether the milestone was reached, with evidence, by the end of its due day. */
function reachedInTime({ dueDate, reachedAt, evidence }: DueMilestone): boolean {
  if (!dueDate || !reachedAt || !evidence?.trim()) return false;
  // The form stores a date as UTC 0:00, so compare against that day's JST end.
  return reachedAt <= new Date(`${weekKey(dueDate)}T23:59:59.999+09:00`);
}

function milestoneRate(rows: DueMilestone[], end: Date): Ratio {
  const from = new Date(end.getTime() - MILESTONE_WINDOW_MS);
  const due = rows.filter((m) => inRange(m.dueDate, from, end));
  return ratio(due.filter(reachedInTime).length, due.length);
}

function stallRate(activities: number[][], end: Date): Ratio {
  const from = end.getTime() - STALL_WINDOW_MS;
  const to = end.getTime() - RESUME_MS;
  let stalls = 0;
  let resumed = 0;
  for (const times of activities) {
    times.forEach((time, i) => {
      const next = times[i + 1];
      // Exactly seven days later is not a stall yet.
      if (next !== undefined && next - time <= STALL_MS) return;
      const start = time + STALL_MS;
      if (start < from || start >= to) return;
      stalls += 1;
      if (next !== undefined && next - start <= RESUME_MS) resumed += 1;
    });
  }
  return ratio(resumed, stalls);
}

function studyWeeks(times: Date[], end: Date): number {
  return Array.from({ length: STUDY_WEEKS }, (_, i) => i).filter((i) => {
    const to = new Date(end.getTime() - i * WEEK_MS);
    const from = new Date(to.getTime() - WEEK_MS);
    return times.some((at) => inRange(at, from, to));
  }).length;
}

/** One read of everything the three metrics need for all the weeks. */
async function readGoalRows(db: AppMetricsDb, oldest: WeekWindow): Promise<GoalRows> {
  // A stall starting in the oldest window follows an activity at most 49 days
  // before that week's end; anything earlier cannot change a result.
  const activityFloor = new Date(oldest.end.getTime() - STALL_WINDOW_MS - STALL_MS);
  const dueFloor = new Date(oldest.end.getTime() - MILESTONE_WINDOW_MS);
  const [due, reached, tasks, pomodoros, studies] = await Promise.all([
    db.milestone.findMany({
      where: { dueDate: { gte: dueFloor } },
      select: { dueDate: true, reachedAt: true, evidence: true },
    }),
    db.milestone.findMany({
      where: { reachedAt: { gte: activityFloor } },
      select: { projectId: true, reachedAt: true },
    }),
    db.task.findMany({
      where: { completedAt: { gte: activityFloor }, projectId: { not: null } },
      select: { projectId: true, completedAt: true },
    }),
    db.pomodoroSession.findMany({
      where: { completedAt: { gte: activityFloor }, taskId: { not: null } },
      select: { taskId: true, completedAt: true },
    }),
    db.goalStudyResult.findMany({
      where: { createdAt: { gte: activityFloor } },
      select: { projectId: true, createdAt: true },
    }),
  ]);
  // Looked up separately: a relation filter here scans the whole table.
  const pomodoroTasks = await db.task.findMany({
    where: {
      id: { in: [...new Set(pomodoros.map((p) => p.taskId as number))] },
      projectId: { not: null },
    },
    select: { id: true, projectId: true },
  });
  const goalOfTask = new Map(pomodoroTasks.map((t) => [t.id, t.projectId as number]));

  const byGoal = new Map<number, number[]>();
  const add = (goal: number | null | undefined, at: Date | null) => {
    if (goal === null || goal === undefined || !at) return;
    const times = byGoal.get(goal);
    if (times) times.push(at.getTime());
    else byGoal.set(goal, [at.getTime()]);
  };
  for (const t of tasks) add(t.projectId, t.completedAt);
  for (const p of pomodoros) add(goalOfTask.get(p.taskId as number), p.completedAt);
  for (const s of studies) add(s.projectId, s.createdAt);
  for (const m of reached) add(m.projectId, m.reachedAt);

  return {
    milestones: due,
    activities: [...byGoal.values()].map((times) => times.sort((a, b) => a - b)),
    studyTimes: studies.map((s) => s.createdAt),
  };
}

/**
 * Count the goal metrics of every week.
 *
 * @param db - Database client / DBクライアント
 * @param weeks - Weeks, oldest first, at least one / 古い順の週
 * @returns Metrics in the same order / 同じ順の指標
 */
export async function computeGoalMetrics(
  db: AppMetricsDb,
  weeks: WeekWindow[],
): Promise<GoalMetrics[]> {
  const rows = await readGoalRows(db, weeks[0]!);
  return weeks.map(({ end }) => ({
    milestoneOnTimeRate: milestoneRate(rows.milestones, end),
    stallResumeRate: stallRate(rows.activities, end),
    studyResultWeeks: studyWeeks(rows.studyTimes, end),
  }));
}
