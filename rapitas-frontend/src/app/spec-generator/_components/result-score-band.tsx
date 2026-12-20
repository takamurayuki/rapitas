'use client';
// result-score-band

import type { GenerateResult } from '../_types/types';
import { ScoreRing } from './score-ring';
import { DegradedNotice } from './degraded-notice';
import { MUTED, SURFACE } from './wizard-ui';

interface ResultScoreBandProps {
  /** Translation function / 翻訳関数 */
  t: (key: string) => string;
  result: GenerateResult | null;
}

/**
 * Summary band of the result screen: degraded notice, score ring and the
 * tech-rationale box, in that order.
 *
 * @param props - ResultScoreBandProps / ResultScoreBandProps参照
 */
export function ResultScoreBand({ t, result }: ResultScoreBandProps) {
  return (
    <>
      {result?.degraded && <DegradedNotice reason={result.degradedReason} />}

      <ScoreRing score={result?.score ?? 0} label={t('scoreLabel')} />

      {result?.tech_rationale && (
        <div className={`mb-5 px-5 py-4 ${SURFACE}`}>
          <div className="mb-2 text-[10px] tracking-[.12em] text-indigo-600 dark:text-indigo-400">
            {t('techRationale')}
          </div>
          <p className={`text-[13px] leading-loose ${MUTED}`}>{result.tech_rationale}</p>
        </div>
      )}
    </>
  );
}
