/**
 * WorkflowMarkdownBody — verify.md の 場面の表 を、完了条件 × 場面のマス目で出す
 *
 * 2026-12-07: 「場面の表」は30行が平らに並び、判定の印が小さく薄く、名前からも
 * 何の表か分からなかった。表示名を「完了条件ごとの確認結果」にし、件数のまとめと
 * 色付きのマス目で出す。読めない形の表は元のまま出す。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import WorkflowMarkdownBody from './WorkflowMarkdownBody';
import ja from '../../../messages/fragments/ja/16-workflow.json';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, string | number>) => {
    const root = ns === 'workflow' ? ja.workflow : {};
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], root);
    if (typeof text !== 'string') return key;
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));

const TABLE = [
  '| 場面ID | 対象ファイル | 判定 | 根拠 |',
  '| --- | --- | --- | --- |',
  '| AC1-main | `a.ts` | ✅ | 通った |',
  '| AC1-boundary | `a.ts` | ❌ | 閾値ちょうどが落ちる |',
  '| AC2-main | `b.ts` | ✅ | 通った |',
  '| AC2-read_failure | `b.ts` | ➖ | 新しい読み取りなし |',
].join('\n');
const DOC = [
  '## セキュリティ',
  '本文',
  '',
  '## 場面の表',
  '',
  '全4場面を確認しました。',
  '',
  TABLE,
  '',
  '## プレモーテム照合',
  '後ろ',
].join('\n');

const renderBody = (content: string) => render(<WorkflowMarkdownBody content={content} />);

describe('WorkflowMarkdownBody scenario grid', () => {
  it('shows the table under a title that says what it is, not 「場面の表」', () => {
    renderBody(DOC);
    expect(screen.getByRole('heading', { level: 2, name: '完了条件ごとの確認結果' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '場面の表' })).toBeNull();
    // The rest of the document is still rendered around it.
    expect(screen.getByRole('heading', { name: 'セキュリティ' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'プレモーテム照合' })).toBeTruthy();
    expect(screen.getByText('全4場面を確認しました。')).toBeTruthy();
  });

  it('summarises the verdicts', () => {
    renderBody(DOC);
    expect(screen.getByTestId('scenario-summary').textContent).toContain(
      '満たす 2 ／ 未達 1 ／ 対象外 1',
    );
  });

  it('lays criteria out as rows and scenarios as Japanese-named columns, marking a failing row', () => {
    renderBody(DOC);
    const grid = screen.getByTestId('scenario-grid');
    const headers = within(grid)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers).toEqual(['完了条件', '正常', '読み取り失敗', '境界']);
    const ac1 = within(grid).getByTestId('scenario-row-AC1');
    expect(ac1.getAttribute('data-has-fail')).toBe('true');
    expect(within(grid).getByTestId('scenario-row-AC2').getAttribute('data-has-fail')).toBe(
      'false',
    );
    expect(within(ac1).getByTestId('scenario-cell-AC1-boundary').getAttribute('data-verdict')).toBe(
      'fail',
    );
    // A scenario the criterion did not record is shown as empty, not as a verdict.
    expect(
      within(grid).getByTestId('scenario-cell-AC2-boundary').getAttribute('data-verdict'),
    ).toBe('none');
  });

  it('shows the file and the reason of a selected cell', () => {
    renderBody(DOC);
    fireEvent.click(screen.getByTestId('scenario-cell-AC1-boundary'));
    const detail = screen.getByTestId('scenario-detail');
    expect(detail.textContent).toContain('閾値ちょうどが落ちる');
    expect(detail.textContent).toContain('a.ts');
    expect(detail.textContent).toContain('未達');
  });

  it('keeps the original table behind a toggle', () => {
    renderBody(DOC);
    expect(screen.queryByText('AC1-boundary')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '元の表を表示' }));
    expect(screen.getByText('AC1-boundary')).toBeTruthy();
  });

  it('renders an unreadable scenario table as it is', () => {
    renderBody('## 場面の表\n\n| 場面ID | 根拠 |\n| --- | --- |\n| 自由な文 | r |');
    expect(screen.queryByTestId('scenario-grid')).toBeNull();
    expect(screen.getByText('自由な文')).toBeTruthy();
  });
});
