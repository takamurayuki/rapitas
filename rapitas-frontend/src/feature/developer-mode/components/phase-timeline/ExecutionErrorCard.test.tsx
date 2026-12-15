/**
 * ExecutionErrorCard テスト
 *
 * 2026-12-07 (asked): the execution error is shown inside the log as a card,
 * with each diff-review finding, its evidence and the counterexamples readable.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ExecutionErrorCard } from './ExecutionErrorCard';
import ja from '../../../../../messages/fragments/ja/54-phaseTimeline.json';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) => {
    const text = (ja.phaseTimeline.errorCard as Record<string, string>)[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));

const REVIEW = [
  '差分レビュー不合格: 受入基準2: [major] 節全体を文章で済ませる経路がある。（根拠: guidance.ts。） / 受入基準5: [minor] 空白を許さない。（根拠: table.ts。）',
  '',
  '【同種の反例と修正方針】',
  '- 受入基準2 [contract_mismatch] 節全体を文章で済ませる経路がある。',
  '  - ## 境界条件\\n対象なし（純関数）',
  'この種類全体を直し、反例の表をテストにすること。',
].join('\n');

describe('ExecutionErrorCard', () => {
  it('lays a diff-review failure out as findings, evidence, counterexamples and the instruction', () => {
    render(<ExecutionErrorCard message={REVIEW} />);
    const card = screen.getByTestId('execution-error-card');
    expect(card.textContent).toContain('差分レビュー不合格');
    expect(card.textContent).toContain('指摘 2件');
    const findings = screen.getAllByTestId('execution-error-finding');
    expect(findings).toHaveLength(2);
    expect(within(findings[0]).getByText('受入基準2')).toBeTruthy();
    expect(within(findings[0]).getByText('major')).toBeTruthy();
    expect(findings[0].textContent).toContain('根拠:');
    expect(findings[0].textContent).toContain('guidance.ts。');
    const counter = screen.getByTestId('execution-error-counterexamples');
    expect(counter.textContent).toContain('contract_mismatch');
    expect(counter.querySelector('code')?.textContent).toBe('## 境界条件\n対象なし（純関数）');
    expect(card.textContent).toContain('この種類全体を直し、反例の表をテストにすること。');
  });

  it('shows another error as plain text and folds a long one behind 「すべて表示」', () => {
    const long = 'Phase failed: ' + 'x'.repeat(300);
    render(<ExecutionErrorCard message={long} />);
    expect(screen.getByTestId('execution-error-card').textContent).toContain('Phase failed');
    expect(screen.queryAllByTestId('execution-error-finding')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'すべて表示' }));
    expect(screen.getByRole('button', { name: '閉じる' })).toBeTruthy();
  });

  it('shows a short error without the fold button', () => {
    render(<ExecutionErrorCard message="Manually stopped" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
