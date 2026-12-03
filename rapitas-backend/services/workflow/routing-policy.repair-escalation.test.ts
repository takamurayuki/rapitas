/**
 * routing-policy.repair-escalation テスト
 *
 * タスク1757: 実装役を premium に上げるのは実測の能力不足（measuredEscalation）
 * だけで、再試行・高リスク・予測リスクでは上げないことを固定する。旧方針
 * （routing2a E の「差し戻し・再試行で premium」）から書き換えた。premium 抑制
 * （premiumJustified=false）の暫定停止は変わらない。
 */
import { describe, test, expect } from 'bun:test';
import { computeMinTierWithReason } from './routing-policy';

const GAP = '能力不足の実測: 機械の検査の失敗件数(typecheck) 3→3';
const base = { role: 'implementer', taskRetries: 0, riskHigh: false } as const;

describe('実装役は実測の能力不足だけで格上げされる', () => {
  test('実測があれば premium で、理由は測定値の文', () => {
    const r = computeMinTierWithReason({ ...base, measuredEscalation: GAP });
    expect(r.tier).toBe('premium');
    expect(r.reason).toBe(GAP);
  });

  test.each([null, undefined, ''])('実測が %p なら standard', (measuredEscalation) => {
    expect(computeMinTierWithReason({ ...base, measuredEscalation }).tier).toBe('standard');
  });

  test('再試行と高リスクが重なっても、実測が無ければ standard', () => {
    const r = computeMinTierWithReason({
      ...base,
      taskRetries: 3,
      riskHigh: true,
      retryCause: 'diff rejected',
    });
    expect(r.tier).toBe('standard');
  });

  test('高リスクでも、premium にしたのは実測だと理由に残す', () => {
    const r = computeMinTierWithReason({ ...base, riskHigh: true, measuredEscalation: GAP });
    expect(r.reason).toBe(GAP);
  });

  test('他の役割は実測の入力で上がらない', () => {
    const r = computeMinTierWithReason({ ...base, role: 'planner', measuredEscalation: GAP });
    expect(r.tier).toBe('standard');
  });
});

describe('premium 抑制は暫定停止', () => {
  test('premiumJustified=false でも実測の premium を下げない', () => {
    const r = computeMinTierWithReason({
      ...base,
      measuredEscalation: GAP,
      premiumJustified: false,
    });
    expect(r.tier).toBe('premium');
    expect(r.premiumSuppressionSuspended).toBe(true);
    expect(r.reason).toContain('premium抑制は暫定停止中');
  });

  test('抑制が発動しない場面では停止の注記を付けない', () => {
    const r = computeMinTierWithReason({
      ...base,
      measuredEscalation: GAP,
      premiumJustified: true,
    });
    expect(r.premiumSuppressionSuspended).toBeUndefined();
    expect(r.reason).not.toContain('暫定停止');
  });
});
