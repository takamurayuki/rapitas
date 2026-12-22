/**
 * CompanionGoals
 *
 * Reads the person's current goals and how far along each one is, bounded to
 * what ラピ is told. Not responsible for wording any of it.
 */
import { prisma } from '../../config/database';
import { MILESTONE_ORDER, toMilestoneView } from '../goals/goal-views';
import { goalProgress, parseMilestoneCriteria } from '../goals/milestone-achievement';

/** Task statuses that no longer count as work in progress. */
const CLOSED_TASK_STATUSES = ['done', 'completed', 'cancelled', 'archived'];

const MAX_GOALS = 5;
const MAX_UNREACHED_MILESTONES = 5;

/** One unreached milestone, as ラピ is told about it. */
export interface CompanionMilestone {
  name: string;
  paused: boolean;
  dueDate: Date | null;
  criteria: string[];
  /** Top-level tasks filed under the milestone, counted as the goal screen does. */
  tasks?: { done: number; total: number };
}

/** How far a goal has come. */
export interface CompanionProgress {
  /** Reached and all milestones, paused ones included in the total. */
  reached: number;
  total: number;
  /** Latest task update or reflection creation; null when there is neither. */
  lastActivity: Date | null;
  /** The reflection of the latest recorded week; null when none is recorded. */
  week: { weekStart: string; rating: number } | null;
}

/** One current goal (a project) with the themes its open tasks sit in. */
export interface CompanionGoal {
  name: string;
  themes: string[];
  milestones: CompanionMilestone[];
  progress?: CompanionProgress;
}

/** The part of the Prisma client the goal read needs. */
export type CompanionGoalsDb = Pick<typeof prisma, 'project'>;

/** The newest of the given times, ignoring missing ones. */
function latest(times: (Date | undefined)[]): Date | null {
  return times.reduce<Date | null>((max, t) => (t && (!max || t > max) ? t : max), null);
}

/**
 * Read the projects that still have an unreached milestone or an open task.
 *
 * @param db - Client to read with; defaults to the live one / 読み取りに使うクライアント
 * @returns At most five goals: those with unreached milestones first, then the most
 *   recently active / 節目のある順・最後に動いた順の目標（最大 5 件）
 * @throws When the database cannot be read / DB を読めない場合
 */
export async function readCompanionGoals(db: CompanionGoalsDb = prisma): Promise<CompanionGoal[]> {
  const openTask = { status: { notIn: CLOSED_TASK_STATUSES } };
  const projects = await db.project.findMany({
    where: {
      OR: [{ milestones: { some: { status: { not: 'reached' } } } }, { tasks: { some: openTask } }],
    },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    include: {
      // Every milestone and task: reach counts and the last activity need the closed ones too.
      milestones: {
        orderBy: MILESTONE_ORDER,
        include: { tasks: { select: { status: true, parentId: true, updatedAt: true } } },
      },
      tasks: {
        select: {
          status: true,
          themeId: true,
          updatedAt: true,
          theme: { select: { name: true } },
        },
      },
      reflections: { select: { weekStart: true, rating: true, createdAt: true } },
    },
  });
  const goals = projects.map((project) => {
    // The relations default to empty: a missing one must not drop the whole goal section.
    const tasks = project.tasks ?? [];
    const reflections = project.reflections ?? [];
    const themes = new Map<number | string, string>();
    for (const task of tasks) {
      if (task.theme && !CLOSED_TASK_STATUSES.includes(task.status)) {
        themes.set(task.themeId ?? task.theme.name, task.theme.name);
      }
    }
    const week = [...reflections].sort((a, b) => b.weekStart.localeCompare(a.weekStart))[0];
    const { reached, total } = goalProgress(project.milestones);
    const lastActivity = latest([
      ...tasks.map((t) => t.updatedAt),
      ...project.milestones.flatMap((m) => (m.tasks ?? []).map((t) => t.updatedAt)),
      ...reflections.map((r) => r.createdAt),
    ]);
    const milestones = project.milestones
      .filter((m) => m.status !== 'reached')
      .slice(0, MAX_UNREACHED_MILESTONES)
      .map((m) => {
        const view = toMilestoneView({
          ...m,
          tasks: (m.tasks ?? []).filter((t) => t.parentId == null),
        });
        return {
          name: m.name,
          paused: m.status === 'paused',
          dueDate: m.dueDate,
          criteria: parseMilestoneCriteria(m.acceptanceCriteria),
          tasks: { done: view.taskDone, total: view.taskTotal },
        };
      });
    return {
      name: project.name,
      themes: [...themes.values()],
      milestones,
      progress: {
        reached,
        total,
        lastActivity,
        week: week ? { weekStart: week.weekStart, rating: week.rating } : null,
      },
    };
  });
  // Stable sort: the update order above breaks ties.
  return goals
    .sort(
      (a, b) =>
        Number(b.milestones.length > 0) - Number(a.milestones.length > 0) ||
        (b.progress.lastActivity?.getTime() ?? 0) - (a.progress.lastActivity?.getTime() ?? 0),
    )
    .slice(0, MAX_GOALS);
}
