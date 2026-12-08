/**
 * log-patterns/verify-stage-patterns
 *
 * Words the `[VerifyStage] …` marker lines the poll loop writes, and the result
 * line of a verifier run that still has post-verify stages. The tags are a wire
 * format and are not translated.
 */

import type { LogTranslate } from '../log-pattern-rules';
import type { LogPatternRule } from './types';

const KNOWN_STAGES = new Set([
  'diff_review',
  'pre_save_check',
  'local_commit',
  'harness_sync',
  'verification_gate',
  'base_sync',
  'base_sync_gate',
  'reverification_gate',
  'push',
  'pr_creation',
]);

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
    KNOWN_STAGES.has(stage) ? t(`verifyStage.name.${stage}`) : stage;

  return [
    {
      pattern: /^\[VerifyStage\] (verifier-run|boundary)\b/,
      transform: () => ({ category: 'hidden', message: '' }),
    },
    {
      pattern: /^\[VerifyStage\] checking\b/,
      transform: () => ({
        category: 'progress',
        message: t('verifyStage.checking'),
        iconName: 'Loader',
      }),
    },
    {
      pattern: /^\[VerifyStage\] done\b/,
      transform: () => ({ category: 'success', message: t('verifyStage.done'), iconName: 'Check' }),
    },
    {
      pattern: /^\[VerifyStage\] heading\b/,
      transform: () => ({
        category: 'progress',
        message: t('verifyStage.heading'),
        iconName: 'Loader',
      }),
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
    {
      pattern: /^\[VerifyStage\] stopped(?: exec=\S+)? stage=(\S+) result=(\w+) reason=(.*)$/,
      transform: (_l, m) => {
        const [, stage, result, reason] = m;
        const params = { stage: name(stage), reason };
        const key =
          result === 'interrupted'
            ? reason
              ? 'verifyStage.cutOffReason'
              : 'verifyStage.cutOff'
            : reason
              ? 'verifyStage.stoppedAt'
              : 'verifyStage.stoppedNoReason';
        return { category: 'error', message: t(key, params), iconName: 'XCircle' };
      },
    },
    {
      pattern: /^\[VerifyStage\] awaiting-ci\b/,
      transform: () => ({
        category: 'info',
        message: t('verifyStage.awaitingCi'),
        iconName: 'Clock',
      }),
    },
    {
      pattern: /^\[VerifierResult:\s*\w+(?:\s*\(([^)]+)\))?/,
      transform: (_l, m) => ({
        category: 'info',
        message: [t('verifyStage.verifierRunEnded'), m[1]].filter(Boolean).join(' - '),
        iconName: 'Check',
      }),
    },
  ];
}
