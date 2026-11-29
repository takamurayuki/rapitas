/**
 * relief-conditions テスト
 *
 * 格が下の検証を緩和してよいかを決める純粋関数を固定する。機械検査は
 * lint・型・テスト・（テスト必須なら）coverage と red-state・（起動設定があれば）
 * runtime がすべて実際に走って合格し、全体の verdict が pass のときだけ通す。
 * 差分レビューは pass の明示・juryRunId・繰り延べで判定が変わっていないこと・
 * レビュー席2つの回答を求める（task 1589 計画の表 A）。
 */
import { describe, expect, test } from 'bun:test';
import type {
  VerificationCheck,
  VerificationResult,
} from '../../agents/verification/automated-verifier';
import type { JuryGateCompletion } from '../verify-jury-completion';
import {
  bothReviewerSeatsAnswered,
  evaluateJuryForRelief,
  evaluateMeasuredForRelief,
} from './relief-conditions';

const check = (
  name: VerificationCheck['name'],
  over: Partial<VerificationCheck> = {},
): VerificationCheck => ({ name, ran: true, ok: true, errorCount: 0, details: '', ...over });

function measured(over: Partial<VerificationResult> = {}, checks?: VerificationCheck[]) {
  return {
    ok: true,
    verdict: 'pass' as const,
    summary: '',
    changedFiles: ['a.ts'],
    checks: checks ?? [
      check('lint'),
      check('typecheck'),
      check('test'),
      check('format'),
      check('file-size'),
      check('coverage'),
      check('red-state'),
      check('runtime'),
    ],
    ...over,
  } satisfies VerificationResult;
}

const without = (name: string) => measured().checks.filter((c) => c.name !== name);
const opts = { requireTests: true, runtimeConfigured: true };

describe('evaluateMeasuredForRelief', () => {
  test('7種がすべて合格なら通す', () => {
    expect(evaluateMeasuredForRelief(measured(), opts)).toEqual({ ok: true, missing: [] });
  });

  test('テスト必須で coverage がないなら止める', () => {
    const r = evaluateMeasuredForRelief(measured({}, without('coverage')), opts);
    expect(r.ok).toBe(false);
    expect(r.missing).toContain('coverage');
  });

  test('テスト必須で red-state がないなら止める（飛ばした回も含む）', () => {
    const r = evaluateMeasuredForRelief(measured({}, without('red-state')), opts);
    expect(r.ok).toBe(false);
    expect(r.missing).toContain('red-state');
  });

  test('テスト必須でなければ coverage と red-state がなくても通す', () => {
    const checks = measured().checks.filter((c) => c.name !== 'coverage' && c.name !== 'red-state');
    const r = evaluateMeasuredForRelief(measured({}, checks), { ...opts, requireTests: false });
    expect(r.ok).toBe(true);
  });

  test('test が ran:false（対象外でも未実行でも）なら止める', () => {
    const checks = measured().checks.map((c) => (c.name === 'test' ? { ...c, ran: false } : c));
    const r = evaluateMeasuredForRelief(measured({}, checks), opts);
    expect(r.ok).toBe(false);
    expect(r.missing).toContain('test');
  });

  test('lint と typecheck が欠けていても止める', () => {
    expect(evaluateMeasuredForRelief(measured({}, without('lint')), opts).missing).toContain(
      'lint',
    );
    expect(evaluateMeasuredForRelief(measured({}, without('typecheck')), opts).missing).toContain(
      'typecheck',
    );
  });

  test('起動設定があるのに runtime がないなら止める', () => {
    const r = evaluateMeasuredForRelief(measured({}, without('runtime')), opts);
    expect(r.missing).toContain('runtime');
  });

  test('起動設定がなく runtime もなければ通す', () => {
    const r = evaluateMeasuredForRelief(measured({}, without('runtime')), {
      ...opts,
      runtimeConfigured: false,
    });
    expect(r.ok).toBe(true);
  });

  test.each([
    ['verdict unknown', measured({ verdict: 'unknown' })],
    ['unverifiable', measured({ unverifiable: true })],
    [
      'format が ok:false',
      measured(
        { ok: false, verdict: 'fail' },
        measured().checks.map((c) => (c.name === 'format' ? { ...c, ok: false } : c)),
      ),
    ],
    [
      'file-size が indeterminate',
      measured(
        {},
        measured().checks.map((c) => (c.name === 'file-size' ? { ...c, indeterminate: true } : c)),
      ),
    ],
  ])('%s なら止める', (_label, result) => {
    expect(evaluateMeasuredForRelief(result, opts).ok).toBe(false);
  });

  test('scope と acceptance だけが ok:false なら通す（助言のみの検査）', () => {
    const checks = [
      ...measured().checks,
      check('scope', { ok: false }),
      check('acceptance', { ok: false }),
    ];
    expect(evaluateMeasuredForRelief(measured({}, checks), opts).ok).toBe(true);
  });

  test('実測がなければ止める', () => {
    expect(evaluateMeasuredForRelief(null, opts)).toEqual({ ok: false, missing: ['measurement'] });
  });
});

const completion = (over: Partial<JuryGateCompletion> = {}): JuryGateCompletion => ({
  taskId: 1,
  verifySha256: 'sha',
  diffFingerprint: 'fp',
  criteriaRevision: 'rev',
  juryRunId: 7,
  verdict: 'pass',
  outcome: 'passed',
  source: 'http_save',
  completedAt: '2026-11-28T00:00:00.000Z',
  ...over,
});

describe('evaluateJuryForRelief', () => {
  test('pass・juryRunId あり・席2つが回答なら通す', () => {
    expect(evaluateJuryForRelief(completion(), true)).toEqual({ ok: true, missing: [] });
  });

  test.each([
    ['verdict unknown', completion({ verdict: 'unknown' })],
    ['verdict fail', completion({ verdict: 'fail' })],
    ['outcome stopped', completion({ outcome: 'stopped' })],
    ['juryRunId なし', completion({ juryRunId: undefined })],
    [
      '繰り延べで判定が変わった',
      completion({ followUp: { count: 1, reasons: ['x'], verdictChanged: true } }),
    ],
    ['完了記録なし', null],
  ])('%s なら止める', (_label, c) => {
    expect(evaluateJuryForRelief(c, true).ok).toBe(false);
  });

  test('繰り延べがあっても判定が変わっていなければ通す', () => {
    const c = completion({ followUp: { count: 1, reasons: ['x'], verdictChanged: false } });
    expect(evaluateJuryForRelief(c, true).ok).toBe(true);
  });

  test('レビュー席が1つ欠けていたら止める', () => {
    const r = evaluateJuryForRelief(completion(), false);
    expect(r.ok).toBe(false);
    expect(r.missing).toContain('jury_seats');
  });
});

describe('bothReviewerSeatsAnswered', () => {
  const seat = (seatId: string, verdict: string) => ({ seatId, role: 'reviewer', verdict });

  test('reviewer-1 と reviewer-2 がどちらも pass/fail を返していれば true', () => {
    expect(
      bothReviewerSeatsAnswered([seat('reviewer-1', 'pass'), seat('reviewer-2', 'fail')]),
    ).toBe(true);
  });

  test('片方が unknown、片方がない、読めない形なら false', () => {
    expect(
      bothReviewerSeatsAnswered([seat('reviewer-1', 'pass'), seat('reviewer-2', 'unknown')]),
    ).toBe(false);
    expect(bothReviewerSeatsAnswered([seat('reviewer-1', 'pass')])).toBe(false);
    expect(bothReviewerSeatsAnswered(null)).toBe(false);
    // A completion record written before task 1589 has no seats at all.
    expect(bothReviewerSeatsAnswered(undefined)).toBe(false);
    expect(bothReviewerSeatsAnswered('x')).toBe(false);
  });

  test('裁定席の回答はレビュー席の代わりにならない', () => {
    expect(
      bothReviewerSeatsAnswered([
        seat('reviewer-1', 'pass'),
        { seatId: 'verifier', role: 'verifier', verdict: 'pass' },
      ]),
    ).toBe(false);
  });
});
