'use client';
// result-score-band

import type { GenerateResult } from '../_types/types';
import { ScoreRing } from './score-ring';
import { DegradedNotice } from './degraded-notice';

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
        <div
          style={{
            border: '1px solid rgba(99,102,241,.3)',
            background: 'rgba(99,102,241,.06)',
            borderRadius: 10,
            padding: '16px 20px',
            marginBottom: 20,
          }}
        >
          <div
            style={{
              fontSize: 10,
              color: 'var(--accent)',
              letterSpacing: '.12em',
              marginBottom: 8,
            }}
          >
            {t('techRationale')}
          </div>
          <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.85 }}>
            {result.tech_rationale}
          </p>
        </div>
      )}
    </>
  );
}
