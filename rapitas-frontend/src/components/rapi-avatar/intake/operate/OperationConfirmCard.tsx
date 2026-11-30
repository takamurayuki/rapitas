'use client';
/**
 * OperationConfirmCard
 *
 * "1600 を止めて", "1600 の枠を空けて", "1600 を 1588 に依存させて" as a card:
 * what is there now, what changes, and — for a stop — what is lost, behind a
 * tick box. Nothing runs until the person presses the button.
 */
import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Joystick } from 'lucide-react';
import { useOperationConfirm, type DraftPrerequisite } from './useOperationConfirm';

interface Props {
  /** The sentence routed here. / 振り分けられた文 */
  handedOver?: string;
}

function TaskList({ items, empty }: { items: DraftPrerequisite[]; empty: string }) {
  if (items.length === 0) return <p className="text-xs text-zinc-500">{empty}</p>;
  return (
    <ul className="list-disc pl-5 text-xs">
      {items.map((p) => (
        <li key={p.id}>
          #{p.id} {p.title}（{p.status}）
        </li>
      ))}
    </ul>
  );
}

/**
 * @param props - The handed-over sentence / 振り分けられた文
 */
export function OperationConfirmCard({ handedOver }: Props) {
  const t = useTranslations('rapiSupervisor.operate');
  const o = useOperationConfirm();
  const { propose } = o;
  const askedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!handedOver || askedFor.current === handedOver) return;
    askedFor.current = handedOver;
    void propose(handedOver);
  }, [handedOver, propose]);

  const d = o.draft;
  const actionable = d?.kind === 'dependency' || d?.kind === 'free-slot' || d?.kind === 'stop';

  return (
    <div className="space-y-2 p-2 text-sm" data-testid="rapi-operation-confirm">
      <div className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
        <Joystick className="h-4 w-4" aria-hidden />
        {t('title')}
      </div>
      {o.loading && <p className="text-xs text-zinc-500">{t('loading')}</p>}
      {o.error && <p className="text-xs text-red-600 dark:text-red-400">{t('error')}</p>}
      {d?.kind === 'needsTask' && <p className="text-xs">{t('needsTask')}</p>}
      {d?.kind === 'notFound' && <p className="text-xs">{t('notFound', { id: d.taskId })}</p>}

      {d?.kind === 'dependency' && (
        <div className="space-y-1">
          <p className="text-xs font-medium">
            {t('dependency.title')}: #{d.taskId} {d.title}
          </p>
          <p className="text-[11px] text-zinc-500">{t('dependency.current')}</p>
          <TaskList items={d.current} empty={t('dependency.none')} />
          <p className="text-[11px] text-zinc-500">{t('dependency.adding')}</p>
          <TaskList items={d.adding} empty={t('dependency.none')} />
          {d.missing.length > 0 && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              {t('dependency.missing')}: {d.missing.map((id) => `#${id}`).join(', ')}
            </p>
          )}
        </div>
      )}

      {d?.kind === 'free-slot' && (
        <div className="space-y-1">
          <p className="text-xs font-medium">
            {t('freeSlot.title')}: #{d.taskId} {d.title}
          </p>
          <p className="text-[11px] text-zinc-500">{t('freeSlot.holds')}</p>
          <ul className="list-disc pl-5 text-xs">
            {d.holds.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
          {d.warning === 'notHeld' && (
            <p className="text-xs text-amber-700 dark:text-amber-400">{t('freeSlot.notHeld')}</p>
          )}
          <p className="text-xs">{d.queued ? t('freeSlot.queued') : t('freeSlot.notQueued')}</p>
          <p className="text-[10px] text-zinc-500">{t('freeSlot.caution')}</p>
        </div>
      )}

      {d?.kind === 'stop' && (
        <div className="space-y-1">
          <p className="text-xs font-medium">
            {t('stop.title')}: #{d.taskId} {d.title}
          </p>
          <p className="text-[11px] text-red-700 dark:text-red-400">{t('stop.losses')}</p>
          <ul className="list-disc pl-5 text-xs" data-testid="stop-losses">
            {d.losses.map((l) => (
              <li key={l}>{t(`stop.loss.${l}` as never)}</li>
            ))}
          </ul>
          <label className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              aria-label={t('stop.understood')}
              checked={o.acknowledged}
              onChange={(e) => o.setAcknowledged(e.target.checked)}
            />
            {t('stop.understood')}
          </label>
        </div>
      )}

      {actionable &&
        (o.result?.ok ? (
          <p className="text-xs text-emerald-700 dark:text-emerald-400">{t('done')}</p>
        ) : (
          <button
            type="button"
            onClick={() => void o.run()}
            disabled={!o.runnable || o.running}
            className="w-full rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {o.running ? t('sending') : t('confirm')}
          </button>
        ))}
      {o.result && !o.result.ok && (
        <p className="text-xs text-red-600 dark:text-red-400">
          {o.result.inFlight ? t('freeSlot.inFlight') : t('failed', { status: o.result.status })}
        </p>
      )}
    </div>
  );
}
