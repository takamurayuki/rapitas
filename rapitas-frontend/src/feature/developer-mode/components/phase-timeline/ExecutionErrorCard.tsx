'use client';
/**
 * ExecutionErrorCard
 *
 * Shows the last execution's error inside the execution log as a card. A
 * diff-review failure is laid out as findings (criterion, severity, text,
 * evidence), counterexample groups and the closing instruction; any other
 * error is plain text, folded when long. Parsing is in execution-error-parse.ts.
 */
import { useMemo, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { parseExecutionError } from './execution-error-parse';

const SEVERITY_TONE: Record<string, string> = {
  critical: 'bg-red-500/25 text-red-200',
  major: 'bg-red-500/20 text-red-200',
  minor: 'bg-amber-500/20 text-amber-200',
};
const chip = 'rounded px-1.5 py-0.5 text-[10px] font-medium';
const LONG_PLAIN = 240;

/**
 * Render the execution error as a card inside the log.
 *
 * @param props.message - The execution's error message / 実行のエラー文
 */
export function ExecutionErrorCard({ message }: { message: string }) {
  const t = useTranslations('phaseTimeline.errorCard');
  const parsed = useMemo(() => parseExecutionError(message), [message]);
  const [open, setOpen] = useState(false);

  return (
    <div
      data-testid="execution-error-card"
      className="mx-2 my-2 rounded-md border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-zinc-100"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-red-400" aria-hidden />
        <span className="text-[11px] text-red-300">{t('heading')}</span>
        {parsed.kind === 'diff_review' && (
          <>
            <span className="font-semibold text-red-200">{parsed.title}</span>
            {parsed.note && (
              <span className={`${chip} bg-zinc-700 text-zinc-200`}>{parsed.note}</span>
            )}
            <span className="text-[11px] text-zinc-400">
              {t('findingCount', { count: parsed.findings.length })}
            </span>
          </>
        )}
      </div>

      {parsed.kind === 'plain' ? (
        <>
          <p
            className={`whitespace-pre-wrap break-words leading-relaxed text-zinc-200 ${open ? '' : 'line-clamp-4'}`}
          >
            {parsed.text}
          </p>
          {parsed.text.length > LONG_PLAIN && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              className="mt-1 text-[11px] text-red-300 hover:underline"
            >
              {open ? t('showLess') : t('showAll')}
            </button>
          )}
        </>
      ) : (
        <div className="space-y-2">
          <ol className="space-y-2">
            {parsed.findings.map((f, i) => (
              <li
                key={i}
                data-testid="execution-error-finding"
                className="rounded border border-zinc-700/70 bg-zinc-900/70 px-2.5 py-2"
              >
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  <span className={`${chip} bg-indigo-500/25 text-indigo-200`}>
                    {t('criterion', { n: f.criterion })}
                  </span>
                  <span
                    className={`${chip} ${SEVERITY_TONE[f.severity] ?? 'bg-zinc-700 text-zinc-200'}`}
                  >
                    {f.severity}
                  </span>
                </div>
                <p className="leading-relaxed text-zinc-100">{f.text}</p>
                {f.evidence && (
                  <p className="mt-1.5 border-l-2 border-zinc-600 pl-2 leading-relaxed text-zinc-400">
                    <span className="mr-1 text-zinc-500">{t('evidence')}:</span>
                    {f.evidence}
                  </p>
                )}
              </li>
            ))}
          </ol>

          {parsed.counterexamples.length > 0 && (
            <div data-testid="execution-error-counterexamples">
              <p className="mb-1 font-semibold text-zinc-300">{t('counterexamples')}</p>
              <ul className="space-y-1.5">
                {parsed.counterexamples.map((g, i) => (
                  <li key={i} className="rounded bg-zinc-900/50 px-2.5 py-1.5">
                    <div className="mb-1 flex flex-wrap items-center gap-1.5">
                      <span className={`${chip} bg-indigo-500/25 text-indigo-200`}>
                        {t('criterion', { n: g.criterion })}
                      </span>
                      <span className={`${chip} bg-zinc-700 text-zinc-300`}>{g.category}</span>
                      <span className="text-zinc-300">{g.text}</span>
                    </div>
                    <ul className="space-y-0.5">
                      {g.examples.map((ex, j) => (
                        <li key={j}>
                          <code className="block whitespace-pre-wrap rounded bg-black/40 px-1.5 py-0.5 font-mono text-[11px] text-amber-100">
                            {ex}
                          </code>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {parsed.instruction && (
            <p className="rounded bg-amber-500/10 px-2.5 py-1.5 leading-relaxed text-amber-200">
              {parsed.instruction}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
