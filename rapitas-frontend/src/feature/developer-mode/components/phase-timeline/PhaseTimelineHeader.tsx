'use client';

/**
 * phase-timeline/PhaseTimelineHeader
 *
 * 実行ログ header: title, task status badge, VSCode-style search and the log
 * filter. Holds no state of its own.
 */

import { useTranslations } from 'next-intl';
import {
  Terminal,
  Search,
  X,
  CheckCircle2,
  ClockArrowUp,
  OctagonAlert,
  CircleAlert,
  Square,
  CaseSensitive,
  WholeWord,
  Regex,
  ChevronUp,
  ChevronDown,
} from 'lucide-react';
import type { SearchOpts } from './PhaseTabPane';
import {
  POST_VERIFY_TABLE,
  postVerifyLabelKey,
  readPostVerify,
  type PostVerifyPayload,
  type PostVerifyState,
} from '@/types/verify-delivery';

interface PhaseTimelineHeaderProps {
  /** Normalized task status (done / blocked / cancelled / in_progress …) or awaiting_ci. */
  effectiveStatus: string;
  hasRunningPhase: boolean;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  debouncedQuery: string;
  searchOpts: SearchOpts;
  onToggleOpt: (key: keyof SearchOpts) => void;
  matchTotal: number;
  activeMatch: number;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  /** Set when the user left the running phase and can jump back. */
  onJumpToRunning: (() => void) | null;
  filterWarnOnly: boolean;
  onFilterWarnOnlyChange: (warnOnly: boolean) => void;
  /** Coarse state after the diff review passed; words the in-progress badge. */
  postVerify?: PostVerifyPayload;
}

export function PhaseTimelineHeader({
  effectiveStatus,
  hasRunningPhase,
  searchQuery,
  onSearchQueryChange,
  debouncedQuery,
  searchOpts,
  onToggleOpt,
  matchTotal,
  activeMatch,
  onPrevMatch,
  onNextMatch,
  onJumpToRunning,
  filterWarnOnly,
  onFilterWarnOnlyChange,
  postVerify,
}: PhaseTimelineHeaderProps) {
  const t = useTranslations('phaseTimeline');
  // Reuse the original log-viewer header title (実行ログ) so the tabbed view
  // keeps the pre-#785 header composition.
  const tHeader = useTranslations('devMode.logViewerHeader');
  const tAutoRun = useTranslations('autoRun');
  // The same word as the status badge (verify-delivery table) once the diff review passed.
  const after: PostVerifyState | null =
    readPostVerify(postVerify) !== 'done' ? readPostVerify(postVerify) : null;

  const statusBadge =
    effectiveStatus === 'done' || effectiveStatus === 'completed' ? (
      <span className="flex items-center gap-1 rounded bg-green-500/20 px-2 py-0.5 text-xs text-green-400">
        <CheckCircle2 className="h-3 w-3" />
        {t('statusLabel.completed')}
      </span>
    ) : after && effectiveStatus !== 'blocked' && effectiveStatus !== 'cancelled' ? (
      <span
        className={`flex items-center gap-1.5 rounded px-2 py-0.5 text-xs ${
          after === 'auto_merge_stopped'
            ? 'bg-zinc-500/20 text-zinc-300'
            : 'bg-blue-500/20 text-blue-400'
        }`}
      >
        {after === 'auto_merge_stopped' && <CircleAlert className="h-3 w-3" />}
        {POST_VERIFY_TABLE[after].running && (
          <span
            className={`h-1.5 w-1.5 rounded-full bg-blue-400 ${hasRunningPhase ? 'animate-pulse' : ''}`}
          />
        )}
        {tAutoRun(postVerifyLabelKey(after))}
      </span>
    ) : effectiveStatus === 'awaiting_ci' ? (
      <span className="flex items-center gap-1 rounded bg-zinc-500/20 px-2 py-0.5 text-xs text-zinc-300">
        <ClockArrowUp className="h-3 w-3" />
        {t('statusLabel.awaitingCi')}
      </span>
    ) : effectiveStatus === 'blocked' ? (
      <span className="flex items-center gap-1 rounded bg-orange-500/20 px-2 py-0.5 text-xs text-orange-400">
        <OctagonAlert className="h-3 w-3" />
        {t('statusLabel.blocked')}
      </span>
    ) : effectiveStatus === 'cancelled' ? (
      <span className="flex items-center gap-1 rounded bg-zinc-500/20 px-2 py-0.5 text-xs text-zinc-400">
        <Square className="h-3 w-3" />
        {t('statusLabel.cancelled')}
      </span>
    ) : (
      <span className="flex items-center gap-1.5 rounded bg-blue-500/20 px-2 py-0.5 text-xs text-blue-400">
        <span
          className={`h-1.5 w-1.5 rounded-full bg-blue-400 ${hasRunningPhase ? 'animate-pulse' : ''}`}
        />
        {t('statusLabel.inProgress')}
      </span>
    );

  const searchToggles: Array<{
    key: keyof SearchOpts;
    Icon: typeof CaseSensitive;
    label: string;
  }> = [
    { key: 'caseSensitive', Icon: CaseSensitive, label: t('searchToggle.caseSensitive') },
    { key: 'wholeWord', Icon: WholeWord, label: t('searchToggle.wholeWord') },
    { key: 'useRegex', Icon: Regex, label: t('searchToggle.regex') },
  ];

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-700/70 bg-zinc-800 px-3 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <Terminal className="h-4 w-4 shrink-0 text-green-400" />
        <span className="text-sm font-medium text-zinc-200">{tHeader('title')}</span>
        {statusBadge}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <div className="relative">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onSearchQueryChange('');
              if (e.key === 'Enter') {
                e.preventDefault();
                if (e.shiftKey) onPrevMatch();
                else onNextMatch();
              }
            }}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            className="w-64 rounded border border-zinc-600 bg-zinc-900 py-1 pl-7 pr-[5.5rem] text-xs text-zinc-200 transition-all placeholder:text-zinc-500 focus:w-80 focus:border-indigo-400 focus:outline-none"
          />
          <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
          <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
            {searchToggles.map(({ key, Icon, label }) => (
              <button
                key={key}
                type="button"
                onClick={() => onToggleOpt(key)}
                aria-pressed={searchOpts[key]}
                aria-label={label}
                title={label}
                className={`rounded p-0.5 ${
                  searchOpts[key]
                    ? 'bg-indigo-500/40 text-indigo-200'
                    : 'text-zinc-500 hover:bg-zinc-700 hover:text-zinc-300'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchQueryChange('')}
                aria-label={t('clearSearch')}
                className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
        {debouncedQuery.trim() !== '' && (
          <span
            className={`whitespace-nowrap font-mono text-[11px] ${
              matchTotal > 0 ? 'text-zinc-400' : 'text-amber-400'
            }`}
          >
            {matchTotal > 0 ? `${activeMatch + 1}/${matchTotal}` : t('noResults')}
          </span>
        )}
        <button
          type="button"
          onClick={onPrevMatch}
          disabled={matchTotal === 0}
          aria-label={t('prevMatch')}
          title={t('prevMatch')}
          className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200 disabled:opacity-30"
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onNextMatch}
          disabled={matchTotal === 0}
          aria-label={t('nextMatch')}
          title={t('nextMatch')}
          className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200 disabled:opacity-30"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
        {onJumpToRunning && (
          <button
            type="button"
            onClick={onJumpToRunning}
            className="rounded-full bg-emerald-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-500"
          >
            {t('jumpToRunning')}
          </button>
        )}
        <button
          type="button"
          onClick={() => onFilterWarnOnlyChange(false)}
          aria-pressed={!filterWarnOnly}
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
            !filterWarnOnly ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:bg-zinc-800'
          }`}
        >
          {t('filter.all')}
        </button>
        <button
          type="button"
          onClick={() => onFilterWarnOnlyChange(true)}
          aria-pressed={filterWarnOnly}
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
            filterWarnOnly ? 'bg-amber-500 text-white' : 'text-zinc-400 hover:bg-zinc-800'
          }`}
        >
          {t('filter.warnOnly')}
        </button>
      </div>
    </div>
  );
}
