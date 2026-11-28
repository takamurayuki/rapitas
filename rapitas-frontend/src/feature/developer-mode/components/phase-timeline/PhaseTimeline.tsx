'use client';

/**
 * phase-timeline/PhaseTimeline
 *
 * Tabbed execution-log view (task #796, redesigned from #785's accordion on
 * operator feedback: expanding every section was tedious and tall). One tab
 * per phase, the running phase auto-selected, logs rendered as a forced-dark
 * terminal. Falls back to a flat log list when the backend has no phase data
 * for this task (manual non-workflow runs).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Spinner } from '@/components/ui/spinner';
import { SimpleLogEntryList } from '../simple-log-entry/simple-log-entry';
import { transformLogsToSimple } from '../../utils/log-message-transformer';
import { usePhaseTimeline } from '../../hooks/usePhaseTimeline';
import type { PhaseType } from '../../utils/phase-selector';
import { PhaseTabBar, type PhaseTabInfo } from './PhaseTabBar';
import { PhaseTabPane, type SearchOpts } from './PhaseTabPane';
import { PhaseTimelineHeader } from './PhaseTimelineHeader';

const POLL_INTERVAL_MS = 5000;
const SEARCH_DEBOUNCE_MS = 200;

export interface PhaseTimelineProps {
  taskId: number;
  isRunning: boolean;
  /** Raw flat live log lines from useExecutionManager, fed to the running iteration's pane. */
  liveLogs: string[];
}

/**
 * @param taskId - Task whose execution log to render / タスクID
 * @param isRunning - Whether the task's agent is currently executing (drives polling + live tail) / 実行中かどうか
 * @param liveLogs - Raw live log lines forwarded to the running pane / ライブログ行
 */
export function PhaseTimeline({ taskId, isRunning, liveLogs }: PhaseTimelineProps) {
  const t = useTranslations('phaseTimeline');
  // Localizes machine log lines in the flat fallback views (same translator
  // the pane uses — keeps bubble language uniform).
  const tLog = useTranslations('devMode.logTransformer');
  const { phases, taskStatus, plannedMode, loading, refetch } = usePhaseTimeline(taskId);
  const [filterWarnOnly, setFilterWarnOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [searchOpts, setSearchOpts] = useState<SearchOpts>({
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });
  const [matchTotal, setMatchTotal] = useState(0);
  const [activeMatch, setActiveMatch] = useState(0);
  const [selectedPhase, setSelectedPhase] = useState<PhaseType | null>(null);
  const [selectedIteration, setSelectedIteration] = useState<number | null>(null);
  // Once the user picks a tab by hand, stop auto-following the running phase
  // until they jump back ("実行中へ").
  const manualNavRef = useRef(false);

  const hasRunningPhase = phases.some((phase) =>
    phase.iterations.some((iteration) => iteration.status === 'running'),
  );
  // A planner may start after the previous phase has ended, while the parent's
  // execution manager still reports idle. Keep discovering phases during that gap.
  const taskInProgress = taskStatus === 'in-progress' || taskStatus === 'in_progress';

  useEffect(() => {
    if (!isRunning && !hasRunningPhase && !taskInProgress) {
      // Run just ended — one more fetch so the header badge shows the final
      // task status instead of the last mid-run poll's snapshot.
      void refetch();
      return;
    }
    const interval = setInterval(() => void refetch(), POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [isRunning, hasRunningPhase, taskInProgress, refetch]);

  // Debounce so the (potentially large) highlight pass doesn't run per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchQuery), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // New query/toggles/tab — restart match navigation from the first hit.
  useEffect(() => {
    setActiveMatch(0);
  }, [debouncedQuery, searchOpts, selectedPhase, selectedIteration]);

  const runningPhase = useMemo<PhaseType | null>(() => {
    for (const phase of phases) {
      if (phase.iterations.some((it) => it.status === 'running')) return phase.phaseType;
    }
    return null;
  }, [phases]);

  // Real-time tail for the CURRENT execution: the raw SSE stream spans the
  // whole session, so slice from the last start banner (each execution —
  // including repair retries — emits its own).
  const liveTail = useMemo(() => {
    for (let i = liveLogs.length - 1; i >= 0; i--) {
      if (liveLogs[i].includes('Starting execution')) return liveLogs.slice(i);
    }
    return liveLogs;
  }, [liveLogs]);

  // Auto-follow: select the running phase (or the last phase with data) while
  // the user hasn't navigated manually.
  useEffect(() => {
    if (manualNavRef.current) return;
    const target = runningPhase ?? phases[phases.length - 1]?.phaseType ?? null;
    if (target && target !== selectedPhase) {
      setSelectedPhase(target);
      setSelectedIteration(null);
    }
  }, [runningPhase, phases, selectedPhase]);

  // NOTE: Task.status vocabulary is done/todo/in-progress/blocked/cancelled
  // (hyphenated) — normalize before matching.
  const normalizedStatus = (taskStatus ?? '').replace('-', '_');
  const isTerminalStatus = ['done', 'completed', 'cancelled'].includes(normalizedStatus);

  // Full expected tab strip from the planned mode (complexity staging):
  // phases that haven't run yet appear as pending tabs while the task is
  // still active, so the strip is visible from the moment complexity lands.
  const tabs = useMemo<PhaseTabInfo[]>(() => {
    const expected: PhaseType[] =
      plannedMode === 'lightweight'
        ? ['research', 'implement', 'verify']
        : ['research', 'plan', 'implement', 'verify'];
    const actual = new Map(phases.map((p) => [p.phaseType, p]));
    const list: PhaseTabInfo[] = [];
    for (const phaseType of expected) {
      const seg = actual.get(phaseType);
      if (seg) {
        list.push({
          phaseType,
          latestStatus: seg.iterations[seg.iterations.length - 1]?.status ?? 'completed',
          iterationCount: seg.iterations.length,
        });
      } else if (!isTerminalStatus) {
        list.push({ phaseType, latestStatus: 'pending', iterationCount: 0 });
      }
    }
    // Safety: keep any actual phase the expected list didn't predict.
    for (const p of phases) {
      if (!list.some((tab) => tab.phaseType === p.phaseType)) {
        list.push({
          phaseType: p.phaseType,
          latestStatus: p.iterations[p.iterations.length - 1]?.status ?? 'completed',
          iterationCount: p.iterations.length,
        });
      }
    }
    return list;
  }, [phases, plannedMode, isTerminalStatus]);

  const currentPhase = phases.find((p) => p.phaseType === selectedPhase) ?? null;
  const iterations = currentPhase?.iterations ?? [];
  // Default to the running iteration, else the latest.
  const activeIterationNumber =
    selectedIteration ??
    iterations.find((it) => it.status === 'running')?.iterationNumber ??
    iterations[iterations.length - 1]?.iterationNumber ??
    1;
  const activeIteration =
    iterations.find((it) => it.iterationNumber === activeIterationNumber) ?? null;

  const paneIsLive =
    isRunning && currentPhase?.phaseType === runningPhase && activeIteration?.status === 'running';

  const handleMatchCount = useCallback((n: number) => {
    setMatchTotal(n);
    setActiveMatch((a) => (n === 0 ? 0 : Math.min(a, n - 1)));
  }, []);

  const goNextMatch = useCallback(
    () => setActiveMatch((a) => (matchTotal === 0 ? 0 : (a + 1) % matchTotal)),
    [matchTotal],
  );
  const goPrevMatch = useCallback(
    () => setActiveMatch((a) => (matchTotal === 0 ? 0 : (a - 1 + matchTotal) % matchTotal)),
    [matchTotal],
  );

  const toggleOpt = (key: keyof SearchOpts) => setSearchOpts((o) => ({ ...o, [key]: !o[key] }));

  if (loading && phases.length === 0) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-sm text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40 dark:text-zinc-400">
        <Spinner size="sm" />
        {t('loadingDetail')}
      </div>
    );
  }

  // No phase data AND nothing running — flat fallback (manual non-workflow
  // runs). While running, the tab strip renders from the planned mode instead
  // and the pane shows the live stream in real time.
  if (phases.length === 0 && !isRunning) {
    const entries = transformLogsToSimple(liveLogs, tLog);
    // Nothing at all when there is nothing to show. A spinner used to stand
    // here promising an arrival that was never coming, and the replacement
    // line ("まだ実行していません") was redundant: the execution button and
    // the instruction box are already on screen saying exactly that
    // (operator feedback, 2026-10-23). The absence is the message.
    if (entries.length === 0) return null;
    return <SimpleLogEntryList entries={entries} />;
  }

  // Header badge from TASK status: 進行中 until every flow is done — a phase
  // finishing must not flip the badge to 完了 (operator feedback).
  // NOTE: Task.status vocabulary is done/todo/in-progress/blocked/cancelled
  // (hyphenated) — normalize before matching.
  const effectiveStatus = taskStatus ? normalizedStatus : runningPhase ? 'in_progress' : 'done';
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900">
      <PhaseTimelineHeader
        effectiveStatus={effectiveStatus}
        hasRunningPhase={!!runningPhase}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        debouncedQuery={debouncedQuery}
        searchOpts={searchOpts}
        onToggleOpt={toggleOpt}
        matchTotal={matchTotal}
        activeMatch={activeMatch}
        onPrevMatch={goPrevMatch}
        onNextMatch={goNextMatch}
        onJumpToRunning={
          manualNavRef.current && runningPhase && selectedPhase !== runningPhase
            ? () => {
                manualNavRef.current = false;
                setSelectedPhase(runningPhase);
                setSelectedIteration(null);
              }
            : null
        }
        filterWarnOnly={filterWarnOnly}
        onFilterWarnOnlyChange={setFilterWarnOnly}
      />

      <div className="bg-zinc-900">
        <PhaseTabBar
          tabs={tabs}
          selected={selectedPhase ?? tabs[0]?.phaseType ?? 'research'}
          onSelect={(phase) => {
            manualNavRef.current = phase !== runningPhase;
            setSelectedPhase(phase);
            setSelectedIteration(null);
          }}
        />
      </div>

      {iterations.length > 1 && (
        <div className="flex items-center gap-1 border-b border-zinc-800 bg-zinc-950 px-3 py-1">
          {iterations.map((it) => (
            <button
              key={it.iterationNumber}
              type="button"
              onClick={() => setSelectedIteration(it.iterationNumber)}
              aria-pressed={it.iterationNumber === activeIterationNumber}
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                it.iterationNumber === activeIterationNumber
                  ? 'bg-zinc-700 text-zinc-100'
                  : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300'
              }`}
            >
              {t('iterationChip', { n: it.iterationNumber })}
            </button>
          ))}
        </div>
      )}

      {activeIteration ? (
        <PhaseTabPane
          iteration={activeIteration}
          filterWarnOnly={filterWarnOnly}
          searchQuery={debouncedQuery}
          searchOpts={searchOpts}
          activeMatchIndex={activeMatch}
          onMatchCount={handleMatchCount}
          isLive={paneIsLive === true}
          liveLogLines={paneIsLive ? liveTail : null}
        />
      ) : (
        // Pending tab, or the pre-first-execution window: show the live
        // stream when nothing is segmented yet, else a placeholder.
        <div className="dark bg-zinc-950 font-mono">
          {phases.length === 0 && isRunning && liveTail.length > 0 ? (
            <div className="max-h-[340px] overflow-y-auto px-1 py-1">
              <SimpleLogEntryList entries={transformLogsToSimple(liveTail, tLog)} />
            </div>
          ) : (
            <div className="px-3 py-4 text-xs text-zinc-500">{t('noLogsYet')}</div>
          )}
        </div>
      )}
    </div>
  );
}
