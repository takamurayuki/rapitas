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
import { PhaseTabBar } from './PhaseTabBar';
import { buildPhaseTabs } from './build-phase-tabs';
import { PhaseIterationChips } from './code-change';
import { PhaseTabPane, type SearchOpts } from './PhaseTabPane';
import { LogJumpButtons, useLogJumpState } from './LogJumpButtons';
import { usePostVerifyStore } from '@/stores/post-verify-store';
import { PhaseTimelineHeader } from './PhaseTimelineHeader';
import { executionErrorEntry } from './execution-error-entry';
import { currentRunTail } from './live-tail';
import { resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';

const POLL_INTERVAL_MS = 5000;
const SEARCH_DEBOUNCE_MS = 200;

export interface PhaseTimelineProps {
  taskId: number;
  isRunning: boolean;
  /** Raw flat live log lines from useExecutionManager, fed to the running iteration's pane. */
  liveLogs: string[];
  /** The last execution's error, shown as the log's last row. */
  errorMessage?: string | null;
}

/**
 * @param taskId - Task whose execution log to render / タスクID
 * @param isRunning - Whether the task's agent is currently executing (drives polling + live tail) / 実行中かどうか
 * @param liveLogs - Raw live log lines forwarded to the running pane / ライブログ行
 * @param errorMessage - Last execution's error, shown inside the log / 最後の実行のエラー
 */
export function PhaseTimeline({ taskId, isRunning, liveLogs, errorMessage }: PhaseTimelineProps) {
  const t = useTranslations('phaseTimeline');
  // NOTE: Was a card above the log; it is now a row of the log, opened on click
  // (user request, 2026-12-09).
  const errorRows = errorMessage ? [executionErrorEntry(errorMessage, t)] : [];
  // Localizes machine log lines in the flat fallback views (same translator
  // the pane uses — keeps bubble language uniform).
  const tLog = useTranslations('devMode.logTransformer');
  const postVerify = usePostVerifyStore((s) => s.byTask[taskId] ?? null);
  const { phases, taskStatus, plannedMode, awaitingCi, loading, refetch } =
    usePhaseTimeline(taskId);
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
  const { scrollControls, scrollPosition, handleScrollPosition } = useLogJumpState();

  const hasRunningPhase = phases.some((phase) =>
    phase.iterations.some((iteration) => iteration.status === 'running'),
  );
  // A planner may start after the previous phase has ended, while the parent's
  // execution manager still reports idle. Keep discovering phases during that gap.
  const taskInProgress = taskStatus === 'in-progress' || taskStatus === 'in_progress';

  const pollActive = isRunning || hasRunningPhase || taskInProgress;
  const pollHidden = usePollHidden();
  const wasPollHidden = useRef(false);

  useEffect(() => {
    // Run just ended — one more fetch so the header badge shows the final
    // task status instead of the last mid-run poll's snapshot.
    if (!pollActive) void refetch();
  }, [pollActive, refetch]);

  useEffect(() => {
    if (!pollActive) return;
    // Return from the background: catch up now instead of at the next tick.
    if (wasPollHidden.current && !pollHidden) void refetch();
    wasPollHidden.current = pollHidden;
    const interval = setInterval(
      () => void refetch(),
      resolvePollInterval(POLL_INTERVAL_MS, pollHidden),
    );
    return () => clearInterval(interval);
  }, [pollActive, pollHidden, refetch]);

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

  // Real-time tail for the CURRENT execution.
  const liveTail = useMemo(() => currentRunTail(liveLogs), [liveLogs]);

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

  const tabs = useMemo(
    () => buildPhaseTabs(phases, plannedMode, isTerminalStatus),
    [phases, plannedMode, isTerminalStatus],
  );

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
    const entries = [...transformLogsToSimple(liveLogs, tLog), ...errorRows];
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
  const reported = taskStatus ? normalizedStatus : runningPhase ? 'in_progress' : 'done';
  // A CI wait stays in-progress with nobody working; say what it waits for.
  const waitingOnCi = awaitingCi && !runningPhase && reported === 'in_progress';
  const effectiveStatus = waitingOnCi ? 'awaiting_ci' : reported;
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900">
      <PhaseTimelineHeader
        effectiveStatus={effectiveStatus}
        postVerify={postVerify}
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

      {/* Jump buttons sit at the right end of the tab row (2026-11-29), not
          floating over the log. */}
      <div className="flex items-center justify-between bg-zinc-900">
        <PhaseTabBar
          tabs={tabs}
          selected={selectedPhase ?? tabs[0]?.phaseType ?? 'research'}
          onSelect={(phase) => {
            manualNavRef.current = phase !== runningPhase;
            setSelectedPhase(phase);
            setSelectedIteration(null);
          }}
        />
        {activeIteration && (
          <LogJumpButtons controlsRef={scrollControls} position={scrollPosition} />
        )}
      </div>

      <PhaseIterationChips
        iterations={iterations}
        activeIterationNumber={activeIterationNumber}
        onSelect={setSelectedIteration}
        codeChangeCounts={tabs.find((tab) => tab.phaseType === selectedPhase)?.codeChangeCounts}
      />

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
          verifyTaskId={selectedPhase === 'verify' ? taskId : null}
          errorMessage={errorMessage}
          scrollControlsRef={scrollControls}
          onScrollPosition={handleScrollPosition}
        />
      ) : (
        // Pending tab, or the pre-first-execution window: show the live
        // stream when nothing is segmented yet, else a placeholder.
        <div className="dark bg-zinc-950 font-mono">
          {phases.length === 0 && isRunning && liveTail.length > 0 ? (
            <div className="max-h-[340px] overflow-y-auto px-1 py-1">
              <SimpleLogEntryList entries={transformLogsToSimple(liveTail, tLog)} />
            </div>
          ) : errorRows.length > 0 ? (
            <SimpleLogEntryList entries={errorRows} />
          ) : (
            <div className="px-3 py-4 text-xs text-zinc-500">{t('noLogsYet')}</div>
          )}
        </div>
      )}
    </div>
  );
}
