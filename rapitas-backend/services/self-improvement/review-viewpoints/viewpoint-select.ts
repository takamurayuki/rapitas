/**
 * review-viewpoints/viewpoint-select
 *
 * Picks the viewpoint types related to a task's change scope and renders one
 * line per type (task 1586). Pure; reading records is the caller's job.
 */
import { extractPlanDeclaredFiles } from '../../workflow/plan-declared-files';
import {
  MAX_INJECTED_TYPES,
  fixedViewpointType,
  type ViewpointObservation,
} from './viewpoint-catalog';
import { pathsIn } from './viewpoint-sources';

const SAME_FILE_POINTS = 3;
const SAME_DIR_POINTS = 1;
const PATH_CONDITION_POINTS = 2;
const MAX_LINE = 200;

/** One selected viewpoint. */
export interface SelectedViewpoint {
  typeId: string;
  score: number;
  count: number;
  line: { ja: string; en: string };
}

/**
 * The files a task is going to change: the plan's declaration, or without a plan
 * the backticked paths of research.md.
 *
 * @param plan - plan.md or null / 計画
 * @param research - research.md or null / 調査
 * @returns Paths; [] when none are named / 変更範囲
 */
export function changeScope(plan: string | null, research: string | null): string[] {
  if (plan) return extractPlanDeclaredFiles(plan);
  const quoted = [...(research ?? '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
  return pathsIn(...quoted);
}

/**
 * Display name and wording of a type. An approved wording wins.
 *
 * @param typeId - Type id / 型ID
 * @param observations - Its findings, oldest first / その型の指摘（古い順）
 * @param approved - Approved wordings by type / 承認済みの文言
 * @returns Name and probe / 名前と観点の文
 */
export function describeViewpoint(
  typeId: string,
  observations: readonly ViewpointObservation[],
  approved: ReadonlyMap<string, string> = new Map(),
): { name: string; probe: { ja: string; en: string } } {
  const fixed = fixedViewpointType(typeId);
  const first = observations[0]?.text ?? typeId;
  const name = fixed?.name ?? `一覧外: ${first.slice(0, 30)}`;
  const text = approved.get(typeId);
  if (text) return { name, probe: { ja: text, en: text } };
  return { name, probe: fixed?.probe ?? { ja: first, en: first } };
}

const dirOf = (path: string) => path.split('/').slice(0, -1).join('/');
const sameTail = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

/** Points one past finding adds for the files about to change. */
function relation(observation: ViewpointObservation, scope: readonly string[]): number {
  let points = 0;
  for (const entry of scope) {
    const declared = entry.replace(/\/\*+.*$|\/$/g, '');
    const isFile = /\.[A-Za-z0-9]+$/.test(declared);
    for (const file of observation.files) {
      if (isFile && sameTail(file, declared)) return SAME_FILE_POINTS;
      const dir = isFile ? dirOf(declared) : declared;
      if (dir.split('/').length < 2) continue;
      const under = isFile ? sameTail(dirOf(file), dir) : `/${file}`.includes(`/${dir}/`);
      if (under) points = SAME_DIR_POINTS;
    }
  }
  return points;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The related types, most related first, at most MAX_INJECTED_TYPES.
 *
 * @param observations - Findings, oldest first / 指摘（古い順）
 * @param scope - Files about to change / 変更範囲
 * @param approved - Approved wordings by type / 承認済みの文言
 * @returns Selected viewpoints / 選んだ観点
 */
export function selectViewpoints(
  observations: readonly ViewpointObservation[],
  scope: readonly string[],
  approved: ReadonlyMap<string, string>,
): SelectedViewpoint[] {
  if (scope.length === 0) return [];
  const byType = new Map<string, ViewpointObservation[]>();
  for (const o of observations) byType.set(o.typeId, [...(byType.get(o.typeId) ?? []), o]);
  const selected: SelectedViewpoint[] = [];
  for (const [typeId, rows] of byType) {
    const condition = fixedViewpointType(typeId)?.paths;
    let score = condition && scope.some((f) => condition.test(f)) ? PATH_CONDITION_POINTS : 0;
    for (const row of rows) score += relation(row, scope);
    if (score === 0) continue;
    const { probe } = describeViewpoint(typeId, rows, approved);
    const latest = rows[rows.length - 1]!;
    const example = `タスク#${latest.taskId}「${oneLine(latest.text)}」`;
    const line = (head: string, label: string) =>
      oneLine(`${oneLine(head).slice(0, 110)}（${label}: ${example}`).slice(0, MAX_LINE - 1) + '）';
    selected.push({
      typeId,
      score,
      count: rows.length,
      line: { ja: line(probe.ja, '例'), en: line(probe.en, 'e.g.') },
    });
  }
  return selected
    .sort((a, b) => b.score - a.score || b.count - a.count || a.typeId.localeCompare(b.typeId))
    .slice(0, MAX_INJECTED_TYPES);
}
