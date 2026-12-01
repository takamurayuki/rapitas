/**
 * parallel-safety-rules.patterns tests
 *
 * Pattern-vs-pattern overlap (task 1672): two globs overlap only when they can
 * name the same path; shapes that cannot be judged keep the prefix-match result.
 * Sets are built directly because collectPlanFiles drops shallow patterns.
 */
import { describe, expect, test } from 'bun:test';
import { overlappingEntries, type PlanFileSet } from '../parallel-safety-rules';

const side = (...patterns: string[]): PlanFileSet => ({
  files: [],
  patterns,
  ignoredPatterns: [],
});

/** Overlap count in both argument orders; the judgement must be symmetric. */
const counts = (a: string, b: string): number[] => [
  overlappingEntries(side(a), side(b)).length,
  overlappingEntries(side(b), side(a)).length,
];

const DIR = 'services/workflow';
const SUB = `${DIR}/late-fail-verify/**`;

describe('patterns that cannot name the same path', () => {
  test.each([
    [`rapitas-backend/${DIR}/*.test.ts`, `rapitas-backend/${SUB}`],
    [`${DIR}/*.test.ts`, SUB],
    [`rapitas-backend/${DIR}/*.test.ts`, SUB],
    [`${DIR}/*.test.ts`, `rapitas-backend/${SUB}`],
    [`${DIR}/*.test.ts`, `${DIR}/*.tsx`],
    [`${DIR}/*.test.ts`, `${DIR}/late-fail-verify/*.test.ts`],
    [`${DIR}/**/*.test.ts`, `${DIR}/late-fail-verify/*.tsx`],
  ])('%s and %s do not overlap', (a, b) => {
    expect(counts(a, b)).toEqual([0, 0]);
  });

  test('only the pair that can meet is reported', () => {
    const a = side(`${DIR}/*.test.ts`, `${DIR}/late-fail-verify/a*`);
    expect(overlappingEntries(a, side(SUB))).toEqual([`${DIR}/late-fail-verify/a* ~ ${SUB}`]);
  });

  test('an empty set overlaps nothing', () => {
    expect(overlappingEntries(side(), side(SUB))).toEqual([]);
    expect(overlappingEntries(side(), side())).toEqual([]);
  });
});

describe('patterns that can name the same path', () => {
  test.each([
    [`${DIR}/**`, SUB],
    [SUB, SUB],
    [`${DIR}/**/*.test.ts`, SUB],
    [`${DIR}/**/late-fail-verify/*.ts`, SUB],
    [`${DIR}/*`, SUB],
    [`${DIR}/*.test.ts`, `${DIR}/*.ts`],
    [`${DIR}/auto-*.ts`, `${DIR}/*.test.ts`],
    [`${DIR}/*-verify/**`, SUB],
    [`${DIR}/*.test.ts`, `${DIR}/**`],
    [`rapitas-backend/${DIR}/**`, SUB],
  ])('%s and %s overlap', (a, b) => {
    expect(counts(a, b)).toEqual([1, 1]);
  });
});

describe('shapes that cannot be judged keep the prefix-match result', () => {
  test.each([
    [`${DIR}/*.{ts,tsx}`, SUB],
    [`${DIR}/*.[tj]s`, SUB],
    [`${DIR}/*.(test).ts`, SUB],
    [`${DIR}/*.t?`, SUB],
    [`${DIR}/*!.ts`, SUB],
    [`${DIR}/late**`, SUB],
    [`${DIR}/*/`, SUB],
    [`${DIR}/./*.ts`, `${DIR}/./late-fail-verify/**`],
    [`${DIR}/../*.ts`, `${DIR}/../late-fail-verify/**`],
    ['*.md', `${DIR}/**`],
  ])('%s and %s stay overlapping', (a, b) => {
    expect(counts(a, b)).toEqual([1, 1]);
  });

  test.each([
    [`!${DIR}/**`, SUB],
    ['a/b/{x,y}/**', 'a/b/x/**'],
  ])('%s and %s stay apart', (a, b) => {
    expect(counts(a, b)).toEqual([0, 0]);
  });
});
