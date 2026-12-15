'use client';
/**
 * ScenarioGrid
 *
 * Shows verify.md's scenario table as a grid: acceptance criteria as rows,
 * check scenarios as columns, one coloured mark per cell, a verdict summary,
 * the selected cell's file and reason, and the original table behind a toggle.
 * Only renders; parsing lives in scenario-table.ts.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { MarkdownView } from '../markdown/MarkdownView';
import type { ScenarioRow, ScenarioVerdict } from './scenario-table';

interface ScenarioGridProps {
  rows: ScenarioRow[];
  /** The original table, shown on request. */
  tableMarkdown: string;
}

// Known scenarios first, in the order the self-check asks them; others follow as found.
const KNOWN_ORDER = ['main', 'ordering', 'read_failure', 'boundary', 'real_call', 'duplicate'];

const MARK: Record<ScenarioVerdict | 'none', string> = {
  pass: '✓',
  fail: '✕',
  na: '–',
  unknown: '?',
  none: '',
};
const TONE: Record<ScenarioVerdict | 'none', string> = {
  pass: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  fail: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
  na: 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400',
  unknown: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  none: 'bg-transparent text-zinc-300 dark:text-zinc-600',
};

/**
 * Renders the criterion × scenario grid with a summary and a detail panel.
 *
 * @param rows - Parsed scenario rows. / 読み取った場面の行
 * @param tableMarkdown - Original table markdown. / 元の表
 */
export default function ScenarioGrid({ rows, tableMarkdown }: ScenarioGridProps) {
  const t = useTranslations('workflow');
  const [selected, setSelected] = useState<ScenarioRow | null>(null);
  const [showTable, setShowTable] = useState(false);

  const { criteria, perspectives, byKey, counts } = useMemo(() => {
    const criteriaList = [...new Set(rows.map((r) => r.criterion))].sort(
      (a, b) => Number(a.slice(2)) - Number(b.slice(2)),
    );
    const found = new Set(rows.map((r) => r.perspective));
    const ordered = [
      ...KNOWN_ORDER.filter((p) => found.has(p)),
      ...[...found].filter((p) => !KNOWN_ORDER.includes(p)),
    ];
    const map = new Map(rows.map((r) => [`${r.criterion}-${r.perspective}`, r]));
    const tally = { pass: 0, fail: 0, na: 0, unknown: 0 };
    for (const r of rows) tally[r.verdict] += 1;
    return { criteria: criteriaList, perspectives: ordered, byKey: map, counts: tally };
  }, [rows]);

  const label = (p: string) => (KNOWN_ORDER.includes(p) ? t(`scenarioTable.perspective.${p}`) : p);

  return (
    <div className="!my-4 space-y-3">
      <div data-testid="scenario-summary" className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-zinc-700 dark:text-zinc-200">
          {t('scenarioTable.summary', counts)}
        </span>
        {counts.unknown > 0 && (
          <span className="text-amber-700 dark:text-amber-300">
            {t('scenarioTable.unknownCount', { count: counts.unknown })}
          </span>
        )}
      </div>

      <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-700">
        <table data-testid="scenario-grid" className="!my-0 w-full border-collapse text-xs">
          <thead className="bg-zinc-100 dark:bg-zinc-800/80">
            <tr>
              <th className="px-3 py-2 text-left font-semibold text-zinc-700 dark:text-zinc-200">
                {t('scenarioTable.criterion')}
              </th>
              {perspectives.map((p) => (
                <th
                  key={p}
                  title={
                    KNOWN_ORDER.includes(p) ? t(`scenarioTable.perspectiveHint.${p}`) : undefined
                  }
                  className="whitespace-nowrap px-2 py-2 text-center font-semibold text-zinc-700 dark:text-zinc-200"
                >
                  {label(p)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {criteria.map((c) => {
              const hasFail = rows.some((r) => r.criterion === c && r.verdict === 'fail');
              return (
                <tr
                  key={c}
                  data-testid={`scenario-row-${c}`}
                  data-has-fail={hasFail ? 'true' : 'false'}
                  className={`border-t border-zinc-200 dark:border-zinc-700 ${hasFail ? 'bg-red-50/60 dark:bg-red-950/20' : ''}`}
                >
                  <th
                    scope="row"
                    className={`px-3 py-1.5 text-left font-medium ${hasFail ? 'border-l-2 border-red-400 text-red-700 dark:text-red-300' : 'text-zinc-700 dark:text-zinc-200'}`}
                  >
                    {c}
                  </th>
                  {perspectives.map((p) => {
                    const row = byKey.get(`${c}-${p}`);
                    const verdict = row?.verdict ?? 'none';
                    const isSelected = selected === row && row != null;
                    return (
                      <td key={p} className="px-2 py-1.5 text-center">
                        <button
                          type="button"
                          data-testid={`scenario-cell-${c}-${p}`}
                          data-verdict={verdict}
                          disabled={!row}
                          onClick={() => row && setSelected(isSelected ? null : row)}
                          title={
                            row
                              ? `${t(`scenarioTable.verdict.${row.verdict}`)}: ${row.reason}`
                              : t('scenarioTable.empty')
                          }
                          className={`inline-flex h-6 w-6 items-center justify-center rounded-md text-sm font-bold ${TONE[verdict]} ${isSelected ? 'ring-2 ring-indigo-500' : ''} ${row ? 'cursor-pointer hover:ring-2 hover:ring-indigo-300' : 'cursor-default'}`}
                        >
                          {MARK[verdict]}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {selected && (
        <div
          data-testid="scenario-detail"
          className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-800/50"
        >
          <div className="mb-1 flex flex-wrap items-center gap-2 font-medium text-zinc-700 dark:text-zinc-200">
            <span>
              {selected.criterion} · {label(selected.perspective)}
            </span>
            <span className={`rounded px-1.5 py-0.5 ${TONE[selected.verdict]}`}>
              {t(`scenarioTable.verdict.${selected.verdict}`)}
            </span>
          </div>
          {selected.file && (
            <div className="text-zinc-600 dark:text-zinc-300">
              {t('scenarioTable.file')}: <code>{selected.file}</code>
            </div>
          )}
          <div className="text-zinc-600 dark:text-zinc-300">
            {t('scenarioTable.reason')}: {selected.reason}
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => setShowTable((v) => !v)}
        className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
      >
        {showTable ? t('scenarioTable.hideTable') : t('scenarioTable.showTable')}
      </button>
      {showTable && <MarkdownView content={tableMarkdown} />}
    </div>
  );
}
