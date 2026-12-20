/**
 * ScreenMockViewerActions
 *
 * The right-aligned button row under the large mock: previous, next, the primary button
 * (choose, or choose-and-redraw once comments exist), and for the one-mock check a
 * back-to-three button. Not responsible for what the buttons send.
 */

import { useTranslations } from 'next-intl';

export const BTN_CLASS =
  'rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 transition-colors hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700';
const PRIMARY_CLASS =
  'rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

interface ActionsProps {
  hasPrev: boolean;
  hasNext: boolean;
  submitting: boolean;
  primaryLabel: string;
  onPrev: () => void;
  onNext: () => void;
  onPrimary: () => void;
  /** Present only in the one-mock check. */
  onBack?: () => void;
}

/**
 * Button row.
 *
 * @param props - See {@link ActionsProps}.
 */
export function ScreenMockViewerActions(props: ActionsProps) {
  const t = useTranslations('workflow.screenMock');
  const { submitting, onPrimary } = props;
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 border-t border-zinc-200 pt-3 dark:border-zinc-700">
      <span className="flex flex-wrap items-center justify-end gap-2">
        {props.onBack ? (
          <button
            type="button"
            data-testid="screen-mock-viewer-back"
            disabled={submitting}
            onClick={props.onBack}
            className={BTN_CLASS}
          >
            {t('singleBack')}
          </button>
        ) : (
          <>
            <button
              type="button"
              data-testid="screen-mock-viewer-prev"
              disabled={!props.hasPrev}
              onClick={props.onPrev}
              className={BTN_CLASS}
            >
              {t('prevMock')}
            </button>
            <button
              type="button"
              data-testid="screen-mock-viewer-next"
              disabled={!props.hasNext}
              onClick={props.onNext}
              className={BTN_CLASS}
            >
              {t('nextMock')}
            </button>
          </>
        )}
        <button
          type="button"
          data-testid="screen-mock-viewer-select"
          disabled={submitting}
          onClick={onPrimary}
          onKeyDown={(e) => {
            // Enter chooses directly; preventDefault stops the native click from sending twice.
            if (e.key !== 'Enter') return;
            e.preventDefault();
            e.stopPropagation();
            if (!submitting) onPrimary();
          }}
          className={PRIMARY_CLASS}
        >
          {props.primaryLabel}
        </button>
      </span>
    </div>
  );
}
