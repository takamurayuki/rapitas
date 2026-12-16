/**
 * find-unlisted-tests promotion tests
 *
 * Pins each batch of backend tests promoted out of the unlisted baseline: the gate
 * that must run them, and the retirement of their baseline lines. The check's own
 * rules are covered by find-unlisted-tests.test.ts.
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { getGate, type TestSuiteGate } from './ci-gates';
import { runTestSuiteGate } from './run-gate';
import { parseBaseline } from './find-unlisted-tests';

const BACKEND_DIR = resolve(import.meta.dir, '..');

describe('promoted tests', () => {
  it.each([
    [
      'utils/common',
      'backend-tests',
      [
        'branch-name-generator',
        'cli-path-resolver',
        'error-messages',
        'http-status',
        'human-source',
        'json-extractor',
        'mojibake-detector',
        'pid-alive',
        'shutdown-error.generated',
        'shutdown-error',
        'task-commit-subject',
        'type-guards',
        'windows-shell-escape',
      ],
    ],
    [
      'services/goals',
      'backend-tests',
      [
        'goal-insights.edge',
        'goal-insights',
        'goal-reflection',
        'reflection-prompt-settings',
        'reflection-prompt',
      ],
    ],
    [
      'services/intake',
      'backend-tests',
      [
        'criteria-autofix.reachable',
        'criteria-autofix',
        'intake-criteria-check',
        'intake-gate.enrich-cap',
        'intake-gate',
        'intake-policy',
        'intake-question-template',
        'intake-required-spec',
        'spec-coherence-checker',
        'spec-quality-checker',
      ],
    ],
    ['services/intake', 'sqlite-tests', ['intake-gate.criteria-race']],
    [
      'services/mcp',
      'backend-tests',
      ['concern-tools', 'insight-tools', 'knowledge-tools', 'mcp-server'],
    ],
    ['services/mcp', 'sqlite-tests', ['task-tool-status-block.sqlite']],
    [
      'services/memory/recall',
      'backend-tests',
      [
        'facet-index',
        'hybrid-search',
        'lexical-index',
        'rank-fusion',
        'recall-config',
        'recall-eval-runner',
        'recall-eval-scoring',
        'recall-metrics',
      ],
    ],
    [
      'services/memory/sleep',
      'backend-tests',
      [
        'outcome-reconsolidation.edge',
        'outcome-reconsolidation',
        'similar-merge',
        'sleep-recovery',
        'stale-reference',
      ],
    ],
  ])(
    'runs the promoted %s tests through %s and retires their baseline lines',
    async (dir, gateId, names) => {
      const promoted = names.map((name) => `${dir}/${name}.test.ts`);
      // What scripts/run-gate.ts really hands to `bun test` for a gate; only the spawn is faked.
      const filesRunBy = async (id: string) => {
        let argv: string[] = [];
        // A non-zero exit returns before the coverage floor, which a fake run cannot feed.
        const spawn = ((cmd: string[]) => {
          argv = cmd;
          return { exited: Promise.resolve(7) };
        }) as unknown as typeof Bun.spawn;
        expect(await runTestSuiteGate(getGate(id) as TestSuiteGate, null, { spawn })).toBe(7);
        return argv;
      };
      const gate = await filesRunBy(gateId);
      // A test listed in both would also run in the job that cannot resolve its client.
      const other = await filesRunBy(gateId === 'sqlite-tests' ? 'backend-tests' : 'sqlite-tests');
      const baseline = parseBaseline(
        readFileSync(join(BACKEND_DIR, 'scripts/ci-gate-unlisted-baseline.txt'), 'utf-8'),
      );

      expect(promoted.filter((path) => !gate.includes(path))).toEqual([]);
      expect(promoted.filter((path) => other.includes(path))).toEqual([]);
      expect(promoted.filter((path) => !baseline.disabled.includes(path))).toEqual([]);
      expect(promoted.filter((path) => baseline.active.includes(path))).toEqual([]);
    },
  );
});
