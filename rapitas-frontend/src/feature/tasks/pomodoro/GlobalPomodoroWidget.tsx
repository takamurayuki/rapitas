'use client';
import { useState, useEffect, useRef } from 'react';
import { Coffee, Pause, Hourglass } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { openPomodoroFloatWindow } from './pomodoro-float-launcher';
import {
  usePomodoroStore,
  formatTime,
  DEFAULT_POMODORO_DURATION,
  DEFAULT_SHORT_BREAK,
  DEFAULT_LONG_BREAK,
  type PomodoroState,
} from './pomodoro-store';
import { API_BASE_URL } from '@/utils/api';
import { resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';
import { createLogger } from '@/lib/logger';

const logger = createLogger('GlobalPomodoroWidget');

export default function GlobalPomodoroWidget() {
  const t = useTranslations('pomodoro');
  const [mounted, setMounted] = useState(false);

  // NOTE: null during SSR, only read state on client side
  const [state, setState] = useState<Partial<PomodoroState> | null>(null);

  const stopTimer = usePomodoroStore((s) => s.stopTimer);

  // Only monitor state on client side
  useEffect(() => {
    const timer = setTimeout(() => setMounted(true), 0);

    const updateState = (store: PomodoroState) => {
      setState({
        _hasHydrated: store._hasHydrated,
        isTimerRunning: store.isTimerRunning,
        isPaused: store.isPaused,
        isBreakTime: store.isBreakTime,
        taskId: store.taskId,
        taskTitle: store.taskTitle,
        pomodoroCount: store.pomodoroCount,
        pomodoroSeconds: store.pomodoroSeconds,
        settings: store.settings,
      });
    };

    // Set initial values
    updateState(usePomodoroStore.getState());

    // Monitor changes
    const unsubscribe = usePomodoroStore.subscribe(updateState);

    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const pollHidden = usePollHidden();
  const wasPollHidden = useRef<boolean | null>(null);
  const polledTaskId = useRef<number | null>(null);

  // NOTE: All hooks must be placed before conditional returns
  useEffect(() => {
    if (!state?._hasHydrated || !state?.isTimerRunning || !state?.taskId) {
      wasPollHidden.current = null;
      polledTaskId.current = null;
      return;
    }

    const controller = new AbortController();

    const checkTaskExists = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/tasks/${state.taskId}`, {
          // Unmount abort AND a hard timeout — a request sent during a
          // backend-restart init window is never answered, and without the
          // timeout it leaks one of the 6 per-origin connection slots for
          // the lifetime of this mount (2026-09-03 pool-starvation incident).
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
        });
        if (!controller.signal.aborted && !res.ok) {
          // Stop timer if task not found
          logger.info('Task not found, stopping timer');
          stopTimer();
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        // Don't stop timer on network errors
        logger.warn('Failed to check task existence:', err);
      }
    };

    // Check on start and on return from the background; going to the
    // background only re-arms the timer.
    if (
      polledTaskId.current !== state.taskId ||
      wasPollHidden.current === null ||
      (wasPollHidden.current && !pollHidden)
    ) {
      checkTaskExists();
    }
    wasPollHidden.current = pollHidden;
    polledTaskId.current = state.taskId;

    // Every 30 seconds, stretched while backgrounded
    const intervalId = setInterval(checkTaskExists, resolvePollInterval(30000, pollHidden));

    return () => {
      controller.abort();
      clearInterval(intervalId);
    };
  }, [state?._hasHydrated, state?.isTimerRunning, state?.taskId, stopTimer, pollHidden]);

  // NOTE: Render nothing before mount or when state is unset (hydration safety)
  if (!mounted || !state) return null;

  const {
    _hasHydrated,
    isTimerRunning,
    isPaused,
    isBreakTime,
    taskTitle,
    pomodoroCount,
    pomodoroSeconds,
    settings,
  } = state;

  // NOTE: Render nothing until hydration completes
  if (!_hasHydrated) return null;

  if (!isTimerRunning) return null;

  // Calculate remaining time
  const getRemainingTimeLocal = () => {
    const pomodoroDuration = settings?.pomodoroDuration || DEFAULT_POMODORO_DURATION;
    const shortBreakDuration = settings?.shortBreakDuration || DEFAULT_SHORT_BREAK;
    const longBreakDuration = settings?.longBreakDuration || DEFAULT_LONG_BREAK;

    if (isBreakTime) {
      const breakDuration = (pomodoroCount || 0) % 4 === 0 ? longBreakDuration : shortBreakDuration;
      return breakDuration - (pomodoroSeconds || 0);
    }
    return pomodoroDuration - (pomodoroSeconds || 0);
  };

  const remainingTime = getRemainingTimeLocal();

  // Select icon based on current status
  const getIcon = () => {
    if (isBreakTime) {
      return <Coffee className="w-4 h-4 text-green-500" />;
    } else if (isPaused) {
      return <Pause className="w-4 h-4 text-orange-500" />;
    } else {
      return <Hourglass className="w-4 h-4 text-indigo-500 animate-pulse" />;
    }
  };

  const getButtonStyle = () => {
    if (isBreakTime) {
      return 'bg-green-50 dark:bg-green-950 border-green-300 dark:border-green-700';
    } else if (isPaused) {
      return 'bg-orange-50 dark:bg-orange-950 border-orange-300 dark:border-orange-700';
    }
    // Working (active) state
    return 'bg-indigo-50 dark:bg-indigo-950 border-indigo-300 dark:border-indigo-700';
  };

  return (
    <button
      onClick={() => void openPomodoroFloatWindow()}
      className={`flex items-center gap-2 px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-300 border rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-700 transition-colors ${getButtonStyle()}`}
      title={`${taskTitle} - ${t('timeManagement')}`}
    >
      {getIcon()}
      <span>{t('timeManagement')}</span>
      <span className="text-xs font-mono tabular-nums">{formatTime(remainingTime)}</span>
    </button>
  );
}
