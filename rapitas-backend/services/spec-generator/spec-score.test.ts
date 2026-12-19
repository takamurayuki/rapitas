/**
 * spec-score.test
 *
 * Pins the score formula and its failure handling. The AI's own score is never an
 * input, so none of these cases can depend on it.
 */
import { describe, expect, it } from 'bun:test';
import type { SpecFinding } from '../organization/spec-consistency';
import { computeSpecScore, scoreDocumentPackage } from './spec-score';

const finding = (severity: 'error' | 'warning', i = 0): SpecFinding => ({
  code: `c${i}`,
  severity,
  message: 'm',
});
const many = (severity: 'error' | 'warning', n: number) =>
  Array.from({ length: n }, (_, i) => finding(severity, i));

describe('computeSpecScore', () => {
  it('computeSpecScore returns 100 for no findings with scaffold', () => {
    expect(computeSpecScore([], 1)).toBe(100);
  });

  it('computeSpecScore returns 67 for 2 errors and 1 warning', () => {
    expect(computeSpecScore([...many('error', 2), finding('warning')], 3)).toBe(67);
  });

  it('computeSpecScore returns 10 for 6 errors', () => {
    expect(computeSpecScore(many('error', 6), 1)).toBe(10);
  });

  it('computeSpecScore clamps to 0 for 7 and 8 errors', () => {
    expect(computeSpecScore(many('error', 7), 1)).toBe(0);
    expect(computeSpecScore(many('error', 8), 1)).toBe(0);
    expect(computeSpecScore(many('error', 20), 0)).toBe(0);
  });

  it('computeSpecScore returns 80 when scaffold is empty', () => {
    expect(computeSpecScore([], 0)).toBe(80);
  });

  it('computeSpecScore handles warnings only without scaffold', () => {
    expect(computeSpecScore(many('warning', 4), 0)).toBe(100 - 12 - 20);
    expect(computeSpecScore(many('warning', 4), 2)).toBe(88);
  });
});

describe('scoreDocumentPackage', () => {
  const docs = { requirements: 'r', design: 'd', adr: 'a' };

  it('scoreDocumentPackage ignores AI score and returns 85', () => {
    // The AI claimed 99; the function has no parameter to carry it.
    const result = scoreDocumentPackage(docs, 1, () => [finding('error')]);

    expect(result).toEqual({ score: 85 });
    expect(result).not.toHaveProperty('scoreCheckError');
  });

  it('scoreDocumentPackage passes the documents to the check', () => {
    let seen: unknown;
    scoreDocumentPackage(docs, 1, (d) => {
      seen = d;
      return [];
    });

    expect(seen).toEqual(docs);
  });

  it('scoreDocumentPackage returns 0 with scoreCheckError when check throws', () => {
    const fromError = scoreDocumentPackage(docs, 1, () => {
      throw new Error('boom');
    });
    const fromString = scoreDocumentPackage(docs, 1, () => {
      throw 'plain';
    });

    expect(fromError).toEqual({ score: 0, scoreCheckError: 'boom' });
    expect(fromString).toEqual({ score: 0, scoreCheckError: 'plain' });
    expect(fromError).not.toHaveProperty('degradedReason');
  });
});
