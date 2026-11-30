/**
 * EvidenceList.test
 *
 * ラピの判断の根拠（task 1606）: 番号・日付・関連度を並べ、0件なら「根拠なし」、
 * 取得失敗は根拠なしと区別して出す。古い項目と食い違いの注記、人の判断が必要な場合も表示する。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));

import { EvidenceList } from '../EvidenceList';

const NS = 'rapiSupervisor.evidence';

describe('EvidenceList', () => {
  it('番号・日付・関連度を表示する', () => {
    render(
      <EvidenceList
        evidence={{
          status: 'ok',
          needsHuman: false,
          items: [
            {
              ref: 'K-12',
              title: '除外は止めない',
              date: '2026-11-20',
              relevance: 0.72,
              stale: false,
              note: null,
            },
            {
              ref: 'D-3',
              title: '古い判断',
              date: '2026-07-01',
              relevance: 0.31,
              stale: true,
              note: '新しい K-2 と食い違い・不採用',
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(`${NS}.title`)).toBeTruthy();
    expect(screen.getByText('K-12')).toBeTruthy();
    expect(screen.getByText('2026-11-20')).toBeTruthy();
    expect(screen.getByText(`${NS}.relevance:0.72`)).toBeTruthy();
    expect(screen.getByText(`${NS}.stale`)).toBeTruthy();
    expect(screen.getByText('新しい K-2 と食い違い・不採用')).toBeTruthy();
  });

  it('0件なら「根拠なし」', () => {
    render(<EvidenceList evidence={{ status: 'none', needsHuman: false, items: [] }} />);
    expect(screen.getByText(`${NS}.none`)).toBeTruthy();
  });

  it('取得失敗は根拠なしと区別する', () => {
    render(<EvidenceList evidence={{ status: 'unavailable', needsHuman: false, items: [] }} />);
    expect(screen.getByText(`${NS}.unavailable`)).toBeTruthy();
    expect(screen.queryByText(`${NS}.none`)).toBeNull();
  });

  it('人の判断が必要な食い違いを知らせる', () => {
    render(
      <EvidenceList
        evidence={{
          status: 'ok',
          needsHuman: true,
          items: [
            {
              ref: 'K-1',
              title: 'a',
              date: '2026-11-01',
              relevance: 0.5,
              stale: false,
              note: null,
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(`${NS}.needsHuman`)).toBeTruthy();
  });

  it('evidence がなければ何も出さない', () => {
    const { container } = render(<EvidenceList evidence={undefined} />);
    expect(container.textContent).toBe('');
  });
});
