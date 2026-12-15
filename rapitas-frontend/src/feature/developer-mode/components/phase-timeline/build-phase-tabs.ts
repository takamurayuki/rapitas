/**
 * phase-timeline/build-phase-tabs
 *
 * Pure builder of the phase tab strip from the planned mode and the phases
 * that actually ran.
 */

import type { usePhaseTimeline } from '../../hooks/usePhaseTimeline';
import type { PhaseType } from '../../utils/phase-selector';
import type { PhaseTabInfo } from './PhaseTabBar';

type Timeline = ReturnType<typeof usePhaseTimeline>;

/** Rounds by code change; a running round has not ended, so it is not counted. */
function countCodeChanges(phase: Timeline['phases'][number]): PhaseTabInfo['codeChangeCounts'] {
  if (phase.phaseType !== 'implement') return undefined;
  const ended = phase.iterations.flatMap((it) =>
    it.status !== 'running' && it.codeChange ? [it.codeChange] : [],
  );
  if (ended.length === 0) return undefined;
  const counts = { changed: 0, unchanged: 0, unknown: 0 };
  for (const kind of ended) counts[kind]++;
  return counts;
}

/**
 * Full expected tab strip from the planned mode (complexity staging): phases
 * that haven't run yet appear as pending tabs while the task is still active,
 * so the strip is visible from the moment complexity lands.
 *
 * @param phases - Phases that ran / 実行済みの段階
 * @param plannedMode - Planned workflow mode / 予定モード
 * @param isTerminalStatus - Whether the task has finished / 終了状態か
 * @returns Tabs in display order / タブ一覧
 */
export function buildPhaseTabs(
  phases: Timeline['phases'],
  plannedMode: Timeline['plannedMode'],
  isTerminalStatus: boolean,
): PhaseTabInfo[] {
  const expected: PhaseType[] =
    plannedMode === 'lightweight'
      ? ['research', 'implement', 'verify']
      : ['research', 'plan', 'implement', 'verify'];
  const actual = new Map(phases.map((p) => [p.phaseType, p]));
  const list: PhaseTabInfo[] = [];
  const toTab = (p: Timeline['phases'][number]): PhaseTabInfo => ({
    phaseType: p.phaseType,
    latestStatus: p.iterations[p.iterations.length - 1]?.status ?? 'completed',
    iterationCount: p.iterations.length,
    codeChangeCounts: countCodeChanges(p),
  });
  for (const phaseType of expected) {
    const seg = actual.get(phaseType);
    if (seg) list.push(toTab(seg));
    else if (!isTerminalStatus) {
      list.push({ phaseType, latestStatus: 'pending', iterationCount: 0 });
    }
  }
  // Safety: keep any actual phase the expected list didn't predict.
  for (const p of phases) {
    if (!list.some((tab) => tab.phaseType === p.phaseType)) list.push(toTab(p));
  }
  return list;
}
