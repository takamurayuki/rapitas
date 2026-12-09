/**
 * log-patterns/verify-stage-patterns
 *
 * Words the `[VerifyStage] …` marker lines the poll loop writes. The tags are a
 * wire format and are not translated.
 */

import { isVerifyStage } from '@/types/verify-stage.types';
import type { LogTranslate } from '../log-pattern-rules';
import type { LogPatternRule } from './types';

function durationText(ms: number, t: LogTranslate): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return t('verifyStage.seconds', { seconds });
  return t('verifyStage.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

/**
 * @param t - Translator scoped to `devMode.logTransformer`. / `devMode.logTransformer` にスコープした翻訳関数
 * @returns Rules for the stage lines. / 段の行の分類ルール
 */
export function getVerifyStagePatterns(t: LogTranslate): LogPatternRule[] {
  const name = (stage: string) =>
    t(isVerifyStage(stage) ? `verifyStage.name.${stage}` : 'verifyStage.unknownStage');

  return [
    {
      // NOTE: The verify tab shows the verifier and the diff review only (user request,
      // 2026-12-09). What follows the review — the heading, the later stages, 完了, the wait
      // for CI and where a later stage stopped — is told by the task card and the status
      // badge, so those lines stay in the log as markers and are not shown.
      pattern:
        /^\[VerifyStage\] (verifier-run|boundary|checking|heading|done|stopped|awaiting-ci)\b/,
      transform: () => ({ category: 'hidden', message: '' }),
    },
    {
      pattern: /^\[VerifyStage\] (?:start|end) stage=(?!diff_review\b)\S+/,
      transform: () => ({ category: 'hidden', message: '' }),
    },
    {
      pattern: /^\[VerifyStage\] start stage=(\S+)/,
      transform: (_l, m) => ({
        category: 'progress',
        message: t('verifyStage.started', { stage: name(m[1]) }),
        iconName: 'Play',
      }),
    },
    {
      pattern: /^\[VerifyStage\] end stage=(\S+) run=\S+ result=(\w+) ms=(\S+) gate=(\S+)/,
      transform: (_l, m) => {
        const [, stage, result, ms, gate] = m;
        const params = { stage: name(stage), result: t(`verifyStage.result.${result}`) };
        const duration = ms === '-' ? '' : durationText(Number(ms), t);
        const reuse = gate === '-' ? '' : t(`verifyStage.gate.${gate}`);
        const message =
          duration && reuse
            ? t('verifyStage.endedGate', { ...params, duration, gate: reuse })
            : duration || reuse
              ? t('verifyStage.endedDetail', { ...params, detail: duration || reuse })
              : t('verifyStage.ended', params);
        const ok = result === 'passed' || result === 'skipped';
        return {
          category: ok ? 'success' : 'warning',
          message,
          iconName: ok ? 'Check' : 'AlertTriangle',
        };
      },
    },
  ];
}
