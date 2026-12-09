/**
 * execution-error-entry
 *
 * Turns the last execution's error into one row of the execution log: a short
 * headline, with the findings as the row's expandable detail. Pure; parsing is
 * in execution-error-parse.ts.
 */
import type { UserFriendlyLogEntry } from '../../utils/log-pattern-rules';
import { parseExecutionError } from './execution-error-parse';

type Translate = (key: string, params?: Record<string, string | number>) => string;

const HEADLINE_MAX = 120;

/**
 * @param message - The execution's error message / 実行のエラー文
 * @param t - Translator scoped to `phaseTimeline` / `phaseTimeline` にスコープした翻訳関数
 * @returns The log row for the error / エラーを表すログの行
 */
export function executionErrorEntry(message: string, t: Translate): UserFriendlyLogEntry {
  const parsed = parseExecutionError(message);
  if (parsed.kind === 'plain') {
    const [first = ''] = parsed.text.split('\n');
    const folded = parsed.text.includes('\n') || first.length > HEADLINE_MAX;
    return {
      category: 'error',
      iconName: 'XCircle',
      message: first,
      ...(folded ? { detail: parsed.text } : {}),
    };
  }
  const lines: string[] = [];
  for (const f of parsed.findings) {
    lines.push(`${t('errorCard.criterion', { n: f.criterion })} [${f.severity}] ${f.text}`);
    if (f.evidence) lines.push(`  ${t('errorCard.evidence')}: ${f.evidence}`);
  }
  if (parsed.counterexamples.length > 0) {
    lines.push('', t('errorCard.counterexamples'));
    for (const g of parsed.counterexamples) {
      lines.push(`- ${t('errorCard.criterion', { n: g.criterion })} [${g.category}] ${g.text}`);
      for (const ex of g.examples) lines.push(`    ${ex}`);
    }
  }
  if (parsed.instruction) lines.push('', parsed.instruction);
  const count = t('errorCard.findingCount', { count: parsed.findings.length });
  const note = parsed.note ? `・${parsed.note}` : '';
  return {
    category: 'error',
    iconName: 'XCircle',
    message: `${parsed.title}（${count}${note}）`,
    detail: lines.join('\n'),
  };
}
