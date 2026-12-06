/**
 * execution-error-parse テスト
 *
 * 2026-12-07 (asked): the execution error was one 10px red line clamped to two
 * lines above the log. The diff-review failure is split into its findings,
 * evidence and counterexamples so the log can show it as a card.
 */
import { describe, expect, it } from 'vitest';
import { parseExecutionError } from './execution-error-parse';

const TWO_FINDINGS = [
  '差分レビュー不合格: 受入基準2: [major] 節全体を文章で済ませる経路がある。（根拠: guidance.ts の PLANNER_JA が「対象なし（理由）」と書かせる。） / 受入基準5: [minor] 空白を許さない。（根拠: table.ts の正規表現。）',
  '',
  '【同種の反例と修正方針】',
  '- 受入基準2 [contract_mismatch] 節全体を文章で済ませる経路がある。',
  '  - ## 境界条件\\n対象なし（純関数）',
  '  - ## 境界条件\\n対象なし',
  '- 受入基準5 [input_coverage] 空白を許さない。',
  '  - 該当なし (no shared state)',
  'この種類全体を直し、反例の表をテストにすること。1件だけ直すのは不可。',
].join('\n');

describe('parseExecutionError', () => {
  it('reads every finding with its criterion, severity, text and evidence', () => {
    const r = parseExecutionError(TWO_FINDINGS);
    expect(r.kind).toBe('diff_review');
    if (r.kind !== 'diff_review') return;
    expect(r.title).toBe('差分レビュー不合格');
    expect(r.note).toBeNull();
    expect(r.findings).toEqual([
      {
        criterion: 2,
        severity: 'major',
        text: '節全体を文章で済ませる経路がある。',
        evidence: 'guidance.ts の PLANNER_JA が「対象なし（理由）」と書かせる。',
      },
      {
        criterion: 5,
        severity: 'minor',
        text: '空白を許さない。',
        evidence: 'table.ts の正規表現。',
      },
    ]);
  });

  it('reads the counterexample groups, their examples and the closing instruction', () => {
    const r = parseExecutionError(TWO_FINDINGS);
    if (r.kind !== 'diff_review') throw new Error('not parsed');
    expect(r.counterexamples).toEqual([
      {
        criterion: 2,
        category: 'contract_mismatch',
        text: '節全体を文章で済ませる経路がある。',
        examples: ['## 境界条件\n対象なし（純関数）', '## 境界条件\n対象なし'],
      },
      {
        criterion: 5,
        category: 'input_coverage',
        text: '空白を許さない。',
        examples: ['該当なし (no shared state)'],
      },
    ]);
    expect(r.instruction).toBe(
      'この種類全体を直し、反例の表をテストにすること。1件だけ直すのは不可。',
    );
  });

  it('keeps the note in parentheses after the title', () => {
    const r = parseExecutionError(
      '差分レビュー不合格（人間が指摘を受け入れ）: 受入基準1: [major] 反復を検出できない。（根拠: verify-repeat-reason.ts。）',
    );
    if (r.kind !== 'diff_review') throw new Error('not parsed');
    expect(r.note).toBe('人間が指摘を受け入れ');
    expect(r.findings).toHaveLength(1);
    expect(r.counterexamples).toEqual([]);
    expect(r.instruction).toBeNull();
  });

  it('keeps a finding without evidence', () => {
    const r = parseExecutionError('差分レビュー不合格: 受入基準3: [major] 根拠の無い指摘。');
    if (r.kind !== 'diff_review') throw new Error('not parsed');
    expect(r.findings[0]).toEqual({
      criterion: 3,
      severity: 'major',
      text: '根拠の無い指摘。',
      evidence: null,
    });
  });

  it.each([
    ['a plain failure', 'Phase failed: Phase execution timeout for task 1825 (30 minutes)'],
    ['a stop', 'Manually stopped'],
    ['the title with findings that do not follow the format', '差分レビュー不合格: 何かがおかしい'],
    ['an empty message', ''],
  ])('falls back to plain text for %s', (_name, message) => {
    expect(parseExecutionError(message)).toEqual({ kind: 'plain', text: message.trim() });
  });
});
