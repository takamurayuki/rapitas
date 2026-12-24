'use client';
/**
 * ScreenDesignRuleProposals
 *
 * Design rules proposed from repeated screen comments. Approving files a task
 * that adds the line to the design document; nothing is written here.
 */
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';

const logger = createLogger('ScreenDesignRuleProposals');

interface Evidence {
  id: string;
  taskId: number;
  taskTitle: string;
  text: string;
  elements: { tag: string; text: string }[];
}

interface Proposal {
  id: number;
  rule: string;
  docPath: string;
  evidence: Evidence[];
}

function byTask(evidence: Evidence[]): [number, Evidence[]][] {
  const groups = new Map<number, Evidence[]>();
  for (const item of evidence) groups.set(item.taskId, [...(groups.get(item.taskId) ?? []), item]);
  return [...groups];
}

export function ScreenDesignRuleProposals() {
  const t = useTranslations('screenDesignRules');
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [busy, setBusy] = useState<number[]>([]);
  const [failed, setFailed] = useState<number[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE_URL}/workflow/screen-design-rules`)
      .then((r) => (r.ok ? r.json() : null))
      .then((v: { proposals?: Proposal[] } | null) => {
        if (!cancelled && v?.proposals) setProposals(v.proposals);
      })
      .catch((err) => logger.error('Failed to fetch design rule proposals:', err));
    return () => {
      cancelled = true;
    };
  }, []);

  const review = async (id: number, action: 'approve' | 'reject') => {
    setBusy((prev) => [...prev, id]);
    setFailed((prev) => prev.filter((x) => x !== id));
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/screen-design-rules/${id}/${action}`, {
        method: 'POST',
        headers: { 'X-Rapitas-Source': 'ui' },
      });
      if (res.ok) setProposals((prev) => prev.filter((p) => p.id !== id));
      else setFailed((prev) => [...prev, id]);
    } catch (err) {
      logger.error('Failed to review a design rule proposal:', err);
      setFailed((prev) => [...prev, id]);
    } finally {
      setBusy((prev) => prev.filter((x) => x !== id));
    }
  };

  if (proposals.length === 0) return null;

  return (
    <section className="mb-6" aria-label={t('title')}>
      <h2 className="mb-2 text-sm font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-400">
        {t('title')}
      </h2>
      <div className="space-y-3">
        {proposals.map((p) => {
          const groups = byTask(p.evidence);
          return (
            <article
              key={p.id}
              className="rounded-lg border border-zinc-200 bg-white p-4 dark:border-zinc-700 dark:bg-zinc-800"
            >
              <p className="mb-2 text-base font-semibold text-zinc-900 dark:text-zinc-50">
                {p.rule}
              </p>
              <p className="mb-3 text-xs text-zinc-600 dark:text-zinc-400">
                {t('target')}{' '}
                <code className="rounded bg-zinc-100 px-1 dark:bg-zinc-700">{p.docPath}</code>
                {' · '}
                {t('spread', { count: groups.length })}
              </p>
              {groups.map(([taskId, items]) => (
                <div key={taskId} className="border-t border-zinc-200 pt-3 dark:border-zinc-700">
                  <p className="mb-1 text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                    {t('task', { title: items[0].taskTitle })}
                  </p>
                  <ul className="mb-3 list-disc pl-5 text-sm text-zinc-800 dark:text-zinc-200">
                    {items.map((item) => (
                      <li key={item.id} className="mb-1">
                        {[...new Set(item.elements.map((e) => e.tag))].map((tag) => (
                          <span
                            key={tag}
                            className="mr-1.5 rounded bg-zinc-100 px-1.5 text-xs text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300"
                          >
                            {tag}
                          </span>
                        ))}
                        <span className="whitespace-pre-wrap">{item.text}</span>
                        {item.elements
                          .filter((e) => e.text.trim())
                          .map((e, i) => (
                            <small
                              key={i}
                              className="block text-xs text-zinc-500 dark:text-zinc-400"
                            >
                              {t('pointed', { text: e.text })}
                            </small>
                          ))}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              <div className="flex justify-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-700">
                <button
                  type="button"
                  disabled={busy.includes(p.id)}
                  onClick={() => void review(p.id, 'approve')}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  {t('approve')}
                </button>
                <button
                  type="button"
                  disabled={busy.includes(p.id)}
                  onClick={() => void review(p.id, 'reject')}
                  className="rounded-lg border border-zinc-300 px-4 py-2 text-sm text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  {t('reject')}
                </button>
              </div>
              {failed.includes(p.id) && (
                <p role="alert" className="mt-2 text-xs text-red-600 dark:text-red-400">
                  {t('failed')}
                </p>
              )}
              <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">{t('note')}</p>
            </article>
          );
        })}
      </div>
    </section>
  );
}
