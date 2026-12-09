/**
 * verify-stage-unknown
 *
 * A stage name outside the fixed list never becomes a translation key: the stop
 * notice falls back to 「完了前の検査」 and the execution log does not show it.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import VerifyStageNotice from '../VerifyStageNotice';
import type { VerifyStopState } from '../viewer/verify-review';
import { transformLogsToSimple } from '@/feature/developer-mode/utils/log-transformers';
import ja from '../../../../messages/fragments/ja/36-autoRun.json';

const keys: string[] = [];
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) => {
    keys.push(key);
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], ja.autoRun);
    if (typeof text !== 'string') return key;
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));

const UNKNOWN = ['deploy', '', 'toString'];

describe('未知の段は完了前の検査に落とす', () => {
  it.each(UNKNOWN)('停止の通知: 「%s」', (stage) => {
    keys.length = 0;
    const stop = { stage, result: 'failed', reason: 'x' } as unknown as VerifyStopState;
    render(<VerifyStageNotice stop={stop} />);
    expect(screen.getByTestId('verify-stage-notice').textContent).toBe(
      '完了前の検査で停止しました: x',
    );
    expect(keys.filter((k) => k.startsWith('verifyStop.stage.'))).toEqual([]);
  });

  it('知っている段はその名前を出す', () => {
    render(<VerifyStageNotice stop={{ stage: 'base_sync', result: 'failed', reason: 'x' }} />);
    expect(screen.getByTestId('verify-stage-notice').textContent).toBe(
      'develop の取り込みで停止しました: x',
    );
  });

  // The execution log words the diff review only (user request, 2026-12-09), so a
  // stage it does not know is not shown and never reaches a translation key.
  it.each(['deploy', 'toString'])('実行ログ: 「%s」は出さない', (stage) => {
    const messages = transformLogsToSimple([
      `[VerifyStage] start stage=${stage} run=a\n` +
        `[VerifyStage] end stage=${stage} run=a result=failed ms=- gate=-\n` +
        `[VerifyStage] stopped exec=1 stage=${stage} result=failed reason=\n`,
    ]).map((e) => e.message);
    expect(messages).toEqual([]);
  });
});
