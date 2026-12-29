'use client';
/**
 * ScreenMockResultTabs
 *
 * The two tabs of the result check (#2248): the finished screen and the chosen mock. Not
 * responsible for the panels or for which tab is selected.
 */

import { useTranslations } from 'next-intl';

/** Which side of the result check is shown. */
export type ResultTab = 'result' | 'mock';

const TABS: readonly { key: ResultTab; label: 'tabResult' | 'tabMock' }[] = [
  { key: 'result', label: 'tabResult' },
  { key: 'mock', label: 'tabMock' },
];

interface ScreenMockResultTabsProps {
  /** The selected tab. */
  tab: ResultTab;
  onSelect: (tab: ResultTab) => void;
  /** Element ids of each tab and of the panel it controls. */
  ids: Record<ResultTab, { tab: string; panel: string }>;
}

/**
 * Equal-width tab row, in the fixed order finished screen then chosen mock.
 *
 * @param props - See {@link ScreenMockResultTabsProps}.
 */
export function ScreenMockResultTabs({ tab, onSelect, ids }: ScreenMockResultTabsProps) {
  const t = useTranslations('screenMockResult');
  return (
    <div className="flex gap-2" role="tablist" aria-label={t('tabsLabel')}>
      {TABS.map(({ key, label }) => (
        <button
          key={key}
          id={ids[key].tab}
          type="button"
          role="tab"
          aria-selected={tab === key}
          // NOTE: Only the selected tab points at its panel; the other panel is hidden.
          aria-controls={tab === key ? ids[key].panel : undefined}
          onClick={() => onSelect(key)}
          className={`flex-1 rounded-md border px-3 py-2 text-center text-sm ${
            tab === key
              ? 'border-indigo-500 bg-indigo-50 font-semibold text-indigo-700 dark:border-indigo-500 dark:bg-indigo-900/40 dark:text-indigo-200'
              : 'border-zinc-300 bg-white text-zinc-700 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-200'
          }`}
        >
          {t(label)}
        </button>
      ))}
    </div>
  );
}
