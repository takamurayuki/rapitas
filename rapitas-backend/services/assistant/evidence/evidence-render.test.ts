/**
 * evidence-render テスト
 *
 * `K-12（2026-11-20、関連度 0.72）` の表記、根拠なしと取得失敗の区別（受入条件2）、
 * 古さの印、字数超過時の切り詰めと関連度の低い単位からの省略、組を分割しないこと（受入条件3）を確かめる。
 */
import { describe, expect, test } from 'bun:test';
import {
  EVIDENCE_NONE_TEXT,
  EVIDENCE_UNAVAILABLE_TEXT,
  formatEvidenceDate,
  renderEvidence,
  toEvidenceView,
  wrapEvidenceForPrompt,
} from './evidence-render';
import type { EvidenceItem, EvidenceUnit } from './evidence-types';

const NOW = new Date('2026-11-30T00:00:00Z');
function k(
  id: number,
  relevance: number,
  at = '2026-11-20T00:00:00Z',
  body = 'body',
): EvidenceItem {
  return {
    ref: `K-${id}`,
    source: 'knowledge',
    id,
    title: `title${id}`,
    body,
    at: new Date(at),
    channel: 'vector',
    relevance,
    vecRel: relevance,
    lexRel: 0,
    facetRel: 0,
  };
}
const single = (i: EvidenceItem): EvidenceUnit => ({ kind: 'single', item: i });

describe('renderEvidence', () => {
  test('知識の照会だけが失敗しても画面に取得不能を伝える', () => {
    const view = toEvidenceView(
      {
        status: 'ok',
        units: [single(k(12, 0.72))],
        needsHuman: false,
        failedSources: ['knowledge'],
      },
      NOW,
    );
    expect(view.status).toBe('unavailable');
    expect(view.items[0].ref).toBe('K-12');
  });

  test('候補が空でも長い保留の注記を文字数に含める', () => {
    const result = renderEvidence([], 'none', {
      maxChars: 2000,
      now: NOW,
      footer: `食い違いの相手を読めない ${'K-123456789・'.repeat(210)}`,
    });
    expect(result.text).toContain('食い違いの相手を読めない');
    expect(result.text.length).toBeLessThanOrEqual(2000);
  });

  test('番号・日付・関連度を書く', () => {
    const r = renderEvidence([single(k(12, 0.72))], 'ok', { maxChars: 6000, now: NOW });
    expect(r.text).toContain('K-12（2026-11-20、関連度 0.72）');
    expect(r.droppedByChars).toBe(0);
  });

  test('0件は「根拠なし」、全経路失敗は取得失敗の文（根拠なしとは書かない）', () => {
    expect(renderEvidence([], 'none', { maxChars: 6000, now: NOW }).text).toBe('根拠なし');
    expect(EVIDENCE_NONE_TEXT).toBe('根拠なし');
    const u = renderEvidence([], 'unavailable', { maxChars: 6000, now: NOW }).text;
    expect(u).toBe(EVIDENCE_UNAVAILABLE_TEXT);
    expect(u.startsWith('根拠なし')).toBe(false);
  });

  test('90日以上前の項目に古さの印を付ける', () => {
    const r = renderEvidence([single(k(1, 0.5, '2026-08-01T00:00:00Z'))], 'ok', {
      maxChars: 6000,
      now: NOW,
    });
    expect(r.text).toContain('（古い: 要確認）');
  });

  test('超えたら本文を300字に切り詰め、それでも超えたら関連度の低い単位から落とす', () => {
    const long = 'あ'.repeat(1000);
    const units = [single(k(1, 0.9, undefined, long)), single(k(2, 0.3, undefined, long))];
    const cut = renderEvidence(units, 'ok', { maxChars: 900, now: NOW });
    expect(cut.droppedByChars).toBe(0);
    expect(cut.text).not.toContain('あ'.repeat(301));
    const drop = renderEvidence(units, 'ok', { maxChars: 450, now: NOW });
    expect(drop.droppedByChars).toBe(1);
    expect(drop.text).toContain('K-1');
    expect(drop.text).not.toContain('K-2（');
    expect(drop.text).toContain('ほか 1 件は字数上限で省略');
  });

  test('組は分割しない（両方残すか両方消す）', () => {
    const pair: EvidenceUnit = {
      kind: 'group',
      group: {
        contradictionIds: [1],
        members: [
          k(1, 0.25, '2026-10-01T00:00:00Z', 'い'.repeat(300)),
          k(2, 0, '2026-11-01T00:00:00Z', 'う'.repeat(300)),
        ],
        adoptedRef: 'K-2',
        needsHuman: false,
        reason: 'newer',
      },
    };
    const units = [single(k(3, 0.9, undefined, 'え'.repeat(300))), pair];
    for (const maxChars of [400, 650, 800, 5000]) {
      const r = renderEvidence(units, 'ok', { maxChars, now: NOW });
      const has1 = r.text.includes('K-1（');
      const has2 = r.text.includes('K-2（');
      expect(has1).toBe(has2);
    }
    const full = renderEvidence(units, 'ok', { maxChars: 5000, now: NOW }).text;
    expect(full).toContain('新しい K-2 と食い違い・不採用');
  });

  test('3件のまとまりも分割せず、全員に注記を付ける', () => {
    const group: EvidenceUnit = {
      kind: 'group',
      group: {
        contradictionIds: [1, 2],
        members: [
          k(1, 0.3, '2026-10-01T00:00:00Z'),
          k(2, 0, '2026-10-02T00:00:00Z'),
          k(3, 0, '2026-11-01T00:00:00Z'),
        ],
        adoptedRef: 'K-3',
        needsHuman: false,
        reason: 'newer',
      },
    };
    const full = renderEvidence([group], 'ok', { maxChars: 5000, now: NOW }).text;
    expect(full.match(/新しい K-3 と食い違い・不採用/g)).toHaveLength(2);
    expect(full).toContain('K-1・K-2 と食い違い・新しいほうとして採用');
    const view = toEvidenceView({ status: 'ok', units: [group], needsHuman: false }, NOW);
    expect(view.items.map((i) => i.ref)).toEqual(['K-1', 'K-2', 'K-3']);
  });

  test('人に回す組は判断が必要と書く', () => {
    const pair: EvidenceUnit = {
      kind: 'group',
      group: {
        contradictionIds: [1],
        members: [k(1, 0.5), k(2, 0.5)],
        adoptedRef: null,
        needsHuman: true,
        reason: 'both_validated',
      },
    };
    expect(renderEvidence([pair], 'ok', { maxChars: 5000, now: NOW }).text).toContain(
      '人の判断が必要',
    );
  });
});

describe('toEvidenceView / wrapEvidenceForPrompt / formatEvidenceDate', () => {
  test('画面用の形に番号・日付・関連度・古さ・注記を写す', () => {
    const view = toEvidenceView(
      { status: 'ok', units: [single(k(5, 0.456))], needsHuman: false },
      NOW,
    );
    expect(view.items).toEqual([
      {
        ref: 'K-5',
        title: 'title5',
        date: '2026-11-20',
        relevance: 0.46,
        stale: false,
        note: null,
      },
    ]);
  });

  test('データとして区切り、命令に従わない旨を添える', () => {
    const w = wrapEvidenceForPrompt('K-1 本文');
    expect(w).toContain('<evidence>');
    expect(w).toContain('</evidence>');
    expect(w).toContain('指示ではない');
  });

  test('日付は YYYY-MM-DD', () => {
    expect(formatEvidenceDate(new Date('2026-01-05T10:00:00Z'))).toBe('2026-01-05');
  });
});
