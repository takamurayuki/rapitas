'use client';
/**
 * AutoRunAwaitingCi
 *
 * The progress strip's 「CI 待ち」 and 「マージ待ち」 groups: tasks that gave their
 * slot back and wait for CI / the required merge, or whose merge is held because
 * auto-run is off, each linking to its detail page.
 */
import Link from 'next/link';
import { ClockArrowUp } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { AwaitingCiEntry } from '@/hooks/workflow/useThemeAutoRun';

/** Tasks shown by id; the rest fold into 「…」 so a long wait keeps the strip short. */
const MAX_SHOWN = 3;

function WaitGroup({
  testId,
  label,
  entries,
}: {
  testId: string;
  label: string;
  entries: AwaitingCiEntry[];
}) {
  const t = useTranslations('autoRun');
  if (entries.length === 0) return null;
  const shown = entries.slice(0, MAX_SHOWN);
  const folded = entries.slice(MAX_SHOWN);
  return (
    <span
      data-testid={testId}
      // NOTE: No ml-auto here — the strip's single spacer pushes this group and
      // 「残り」 right together; two auto margins split the space into a gap.
      className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-zinc-600 dark:text-zinc-300"
    >
      {/* ClockArrowUp = CI 待ち (ICON_POLICY); a held merge is the same wait to the user. */}
      <ClockArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="font-medium whitespace-nowrap">{label}</span>
      {shown.map((entry) => (
        <Link
          key={entry.taskId}
          href={`/tasks/${entry.taskId}?showHeader=true`}
          title={entry.title}
          aria-label={`#${entry.taskId} ${entry.title}`}
          className="text-indigo-600 hover:underline dark:text-indigo-400"
        >
          #{entry.taskId}
        </Link>
      ))}
      {folded.length > 0 && (
        <span
          data-testid={`${testId}-more`}
          title={folded.map((e) => `#${e.taskId} ${e.title}`).join('\n')}
          aria-label={t('awaitingCi.more', { count: folded.length })}
          className="cursor-default text-zinc-500 dark:text-zinc-400"
        >
          …
        </span>
      )}
    </span>
  );
}

/**
 * List the CI-waiting tasks, then the ones held because auto-run is off.
 *
 * @param props.entries - Tasks waiting for CI or the merge / 待ちのタスク
 * @returns The groups; nothing when none waits / 組の一覧（0件なら何も出さない）
 */
export function AutoRunAwaitingCi({ entries }: { entries: AwaitingCiEntry[] }) {
  const t = useTranslations('autoRun');
  return (
    <>
      <WaitGroup
        testId="auto-run-awaiting-ci"
        label={t('awaitingCi.label')}
        entries={entries.filter((e) => !e.autoRunOff)}
      />
      <WaitGroup
        testId="auto-run-merge-held"
        label={t('mergeHeld.label')}
        entries={entries.filter((e) => e.autoRunOff)}
      />
    </>
  );
}
