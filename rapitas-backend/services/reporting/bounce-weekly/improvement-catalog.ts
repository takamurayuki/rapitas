/**
 * improvement-catalog
 *
 * Which tasks aim at which number: Task.labels (`improve:<metric>`) is the
 * main source, and a built-in list covers tasks filed before the labels existed
 * (the live database is not rewritten). Not responsible for measuring.
 */
import { BOUNCE_GROUPS, type BounceGroup } from './bounce-group-rules';

export type MetricId =
  | 'bounce:total'
  | `bounce:${BounceGroup}`
  | 'timeout'
  | 'blocked'
  | 'conflict_stop'
  | 'parallel_deferred'
  | 'lead_time'
  | 'tests_not_run';

export const METRIC_IDS: readonly MetricId[] = [
  'bounce:total',
  ...BOUNCE_GROUPS.map((g): MetricId => `bounce:${g}`),
  'timeout',
  'blocked',
  'conflict_stop',
  'parallel_deferred',
  'lead_time',
  'tests_not_run',
];

/** Label marking an improvement task whose number is not written yet. */
export const IMPROVEMENT_LABEL = 'improvement';
export const METRIC_LABEL_PREFIX = 'improve:';

export interface ReportTask {
  id: number;
  title: string;
  /** Task.labels as stored: a JSON string array. */
  labels: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

export interface CatalogEntry {
  taskId: number;
  metrics: MetricId[];
  source: 'builtin' | '1819';
  /** Task 1819's own wording of how to measure the measure. */
  measureName?: string;
  /** The part of that wording no record can give. */
  unavailableMeasure?: string;
}

/** Past tasks, checked against each task's description. */
export const PAST_IMPROVEMENTS: readonly CatalogEntry[] = [
  {
    taskId: 1781,
    metrics: ['tests_not_run'],
    source: '1819',
    measureName: '変更0件のタスクで tests-not-run が週0件',
  },
  { taskId: 1803, metrics: ['timeout'], source: 'builtin' },
  { taskId: 1805, metrics: ['lead_time'], source: 'builtin' },
  { taskId: 1812, metrics: ['parallel_deferred'], source: 'builtin' },
  { taskId: 1820, metrics: ['parallel_deferred'], source: 'builtin' },
  { taskId: 1821, metrics: ['conflict_stop'], source: 'builtin' },
  {
    taskId: 1825,
    metrics: ['bounce:implementation'],
    source: '1819',
    measureName: '境界条件の差し戻しの件数',
    unavailableMeasure: '境界条件の細分は記録から判定しないため未取得',
  },
  {
    taskId: 1826,
    metrics: ['bounce:implementation'],
    source: '1819',
    measureName: '配線の漏れの件数',
    unavailableMeasure: '配線の漏れの細分は記録から判定しないため未取得',
  },
];

export interface ImprovementTarget {
  taskId: number;
  title: string;
  metrics: MetricId[];
  source: 'label' | CatalogEntry['source'];
  measureName?: string;
  unavailableMeasure?: string;
}

export interface UnsetImprovement {
  taskId: number;
  title: string;
  /** The labels that named no known number. */
  labels: string[];
}

function parseLabels(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Split the tasks into those with a target number and those marked as an
 * improvement without a readable one.
 *
 * @param tasks - Candidate tasks / 候補タスク
 * @returns Targets and the tasks whose number is unset, in task id order / 対象と未設定
 */
export function resolveImprovements(tasks: readonly ReportTask[]): {
  targets: ImprovementTarget[];
  unset: UnsetImprovement[];
} {
  const targets: ImprovementTarget[] = [];
  const unset: UnsetImprovement[] = [];
  for (const task of [...tasks].sort((a, b) => a.id - b.id)) {
    const entry = PAST_IMPROVEMENTS.find((e) => e.taskId === task.id);
    const metrics = new Set<MetricId>(entry?.metrics ?? []);
    const unknown: string[] = [];
    let marked = entry !== undefined;
    for (const raw of parseLabels(task.labels)) {
      const label = raw.trim().toLowerCase();
      // Full-width forms are recognised as an attempt, never accepted.
      if (!label.normalize('NFKC').startsWith('improve')) continue;
      marked = true;
      if (label === IMPROVEMENT_LABEL) continue;
      const metric = METRIC_IDS.find((m) => label === `${METRIC_LABEL_PREFIX}${m}`);
      if (metric) metrics.add(metric);
      else unknown.push(raw);
    }
    if (!marked) continue;
    if (metrics.size > 0) {
      targets.push({
        taskId: task.id,
        title: task.title,
        metrics: [...metrics],
        source: entry?.source ?? 'label',
        measureName: entry?.measureName,
        unavailableMeasure: entry?.unavailableMeasure,
      });
    }
    if (metrics.size === 0 || unknown.length > 0) {
      unset.push({ taskId: task.id, title: task.title, labels: unknown });
    }
  }
  return { targets, unset };
}
