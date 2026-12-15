/**
 * review-criteria.test
 *
 * The review criteria live in one module and the diff review, the
 * implementer's self-check and the verifier all render from it (task 1583,
 * acceptance criteria 2 and 4).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  IMPACT_DEFINITION_HEAD,
  PERSPECTIVE_LABELS,
  REVIEW_RUBRIC_ITEMS,
  SCENARIO_PERSPECTIVES,
  SEVERITY_DEFINITION,
  buildScenarioRows,
  classifyPerspective,
  renderImplementerCriteria,
  renderScenarioTable,
  renderSelfReviewCriteria,
  renderVerifierCriteria,
  scenarioId,
} from './review-criteria';
import { buildDiffReviewPrompt } from '../adversarial-diff-review-prompt';
import { implementerSelfCheckPrompt } from '../../../workflow/workflow-verification-evidence-prompt';

// Captured from buildDiffReviewPrompt BEFORE the rubric moved (commit 235d8997e).
const BASELINE = readFileSync(
  join(import.meta.dir, 'fixtures/diff-review-prompt.baseline.txt'),
  'utf8',
);

const FIXED_INPUT = {
  taskTitle: 'T',
  taskDescription: 'D',
  goals: ['g1'],
  constraints: ['c1'],
  planContent: 'P',
  acceptanceCriteria: ['a1', 'a2'],
  diffText: '+x',
  measuredVerification: 'M',
  verifyClaim: 'C',
};

describe('diff review prompt after the move', () => {
  test('is byte-identical to the pre-move prompt', () => {
    expect(buildDiffReviewPrompt(FIXED_INPUT)).toBe(BASELINE);
  });

  test('takes its rubric, severity and impact from review-criteria', () => {
    const prompt = buildDiffReviewPrompt(FIXED_INPUT);
    for (const item of REVIEW_RUBRIC_ITEMS) expect(prompt).toContain(`- ${item}`);
    expect(prompt).toContain(SEVERITY_DEFINITION);
    expect(prompt).toContain(IMPACT_DEFINITION_HEAD);
  });
});

describe('one source for the three roles', () => {
  test('self-review, implementer and verifier all carry the same severity definition', () => {
    expect(renderSelfReviewCriteria()).toContain(SEVERITY_DEFINITION);
    expect(renderImplementerCriteria('ja')).toContain(SEVERITY_DEFINITION);
    expect(renderVerifierCriteria('ja')).toContain(SEVERITY_DEFINITION);
    expect(buildDiffReviewPrompt(FIXED_INPUT)).toContain(SEVERITY_DEFINITION);
  });

  test('self-review carries the diff-review rubric itself', () => {
    const text = renderSelfReviewCriteria();
    for (const item of REVIEW_RUBRIC_ITEMS) expect(text).toContain(item);
    expect(text).toContain(IMPACT_DEFINITION_HEAD);
  });

  test.each(['ja', 'en'] as const)(
    '%s: implementer and verifier list the same perspectives',
    (l) => {
      const impl = implementerSelfCheckPrompt(l);
      const verifier = renderVerifierCriteria(l);
      for (const p of SCENARIO_PERSPECTIVES) {
        expect(impl).toContain(PERSPECTIVE_LABELS[p][l]);
        expect(verifier).toContain(PERSPECTIVE_LABELS[p][l]);
        expect(renderSelfReviewCriteria()).toContain(PERSPECTIVE_LABELS[p].ja);
      }
    },
  );
});

describe('buildScenarioRows', () => {
  test('one row per criterion and perspective, with stable ids', () => {
    const rows = buildScenarioRows(['first', 'second']);
    expect(rows).toHaveLength(2 * SCENARIO_PERSPECTIVES.length);
    expect(rows[0]).toEqual({
      id: 'AC1-main',
      criterionIndex: 1,
      criterion: 'first',
      perspective: 'main',
    });
    expect(rows.map((r) => r.id)).toContain('AC2-duplicate');
  });

  test('ids do not depend on wording', () => {
    const a = buildScenarioRows(['照会に失敗したら撤退する']).map((r) => r.id);
    const b = buildScenarioRows(['照会が失敗したときは撤退すること']).map((r) => r.id);
    expect(a).toEqual(b);
  });

  test('empty criteria give no rows and an empty table', () => {
    expect(buildScenarioRows([])).toEqual([]);
    expect(buildScenarioRows(['  '])).toEqual([]);
    expect(renderScenarioTable([])).toBe('');
  });

  test('table escapes pipes and has one line per row', () => {
    const table = renderScenarioTable(buildScenarioRows(['a | b']));
    expect(table).toContain('a \\| b');
    expect(table.split('\n')).toHaveLength(2 + SCENARIO_PERSPECTIVES.length);
  });

  test('scenarioId format', () => {
    expect(scenarioId(3, 'boundary')).toBe('AC3-boundary');
  });
});

// Task 1761: backslashes are escaped before pipes, and the 120 cap is applied
// to the unescaped text so it never splits an escape sequence.
describe('renderScenarioTable cell escaping', () => {
  const head = 'a'.repeat(119);
  test.each([
    ['a backslash', String.raw`a\b`, String.raw`a\\b`],
    ['a trailing backslash', '末尾\\', '末尾\\\\'],
    ['a backslash before a pipe', String.raw`a\|b`, String.raw`a\\\|b`],
    ['a pipe', 'a|b', String.raw`a\|b`],
    ['plain text', 'abc', 'abc'],
    ['a backslash before a newline', 'a\\\nb', String.raw`a\\ b`],
    ['a backslash as the 120th character', `${head}\\zz`, `${head}\\\\`],
    ['a pipe as the 120th character', `${head}|`, `${head}\\|`],
  ])('escapes %s', (_name, criterion, expected) => {
    const table = renderScenarioTable([
      { id: 'AC1-main', criterionIndex: 1, criterion, perspective: 'main' },
    ]);
    expect(table.split('\n')[2]).toBe(`| AC1-main | ${expected} | main |`);
  });
});

describe('classifyPerspective', () => {
  test.each([
    ['二重の完了', 'duplicate'],
    ['所有を確かめた直後の割り込み', 'ordering'],
    ['照会に失敗したときの撤退', 'read_failure'],
    ['上限ちょうどの値', 'boundary'],
    ['共通の関数に足した切り替えを呼ぶ6経路', 'real_call'],
    ['the save runs twice', 'duplicate'],
    ['機能が要件どおりに動く', 'main'],
  ] as const)('%s → %s', (text, expected) => {
    expect(classifyPerspective(text)).toBe(expected);
  });
});

// Task 1583 F3: the verifier and the implementer receive the whole classification
// basis (rubric, severity, impact), not just the perspectives and severity.
describe('every role receives the same classification basis (F3)', () => {
  test('rubric, severity and every impact line are in all four renderings', async () => {
    const m = await import('./review-criteria');
    const renderings = {
      'verifier ja': m.renderVerifierCriteria('ja'),
      'verifier en': m.renderVerifierCriteria('en'),
      'implementer ja': m.renderImplementerCriteria('ja'),
      'implementer en': m.renderImplementerCriteria('en'),
      'self-review': m.renderSelfReviewCriteria(),
    };
    const required = [
      m.renderDiffReviewRubric(),
      m.SEVERITY_DEFINITION,
      m.IMPACT_DEFINITION_HEAD,
      ...m.IMPACT_DEFINITION_ITEMS,
    ];
    for (const [name, text] of Object.entries(renderings)) {
      for (const part of required)
        expect({ name, has: text.includes(part) }).toEqual({ name, has: true });
    }
  });

  test('the diff review prompt is still byte-identical to the baseline', () => {
    expect(buildDiffReviewPrompt(FIXED_INPUT)).toBe(BASELINE);
  });
});
