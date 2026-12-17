/**
 * ScreenMockViewerTabs
 *
 * The row of tabs above the large mock, one per mock, side by side (the layout the person
 * picked on 2026-12-17). Not responsible for which mock is shown or for the keys.
 */

import { useTranslations } from 'next-intl';
import type { ScreenMockItem } from './screen-mock-payload';

interface TabsProps {
  mocks: ScreenMockItem[];
  currentId: string;
  onNavigate: (id: string) => void;
}

/**
 * Horizontal tabs, equal width; the current one has an indigo border and tint.
 *
 * @param props - See {@link TabsProps}.
 */
export function ScreenMockViewerTabs({ mocks, currentId, onNavigate }: TabsProps) {
  const t = useTranslations('workflow.screenMock');
  return (
    <nav aria-label={t('switcherLabel')} className="flex gap-2">
      {mocks.map((m, i) => {
        const current = m.id === currentId;
        return (
          <button
            key={m.id}
            type="button"
            data-testid={`screen-mock-viewer-tab-${m.id}`}
            aria-current={current ? 'true' : undefined}
            onClick={() => onNavigate(m.id)}
            className={`min-w-0 flex-1 rounded-lg border p-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
              current
                ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40'
                : 'border-zinc-200 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800'
            }`}
          >
            <strong className="block text-zinc-900 dark:text-zinc-100">
              {t('mockLabel', { n: i + 1 })}
            </strong>
            <small className="block truncate text-xs text-zinc-600 dark:text-zinc-400">
              {m.summary}
            </small>
          </button>
        );
      })}
    </nav>
  );
}
