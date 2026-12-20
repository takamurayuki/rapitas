/**
 * workflow-role-prompts.spec-block.test
 *
 * The task-info block every role reads must carry the task's goals and constraints.
 * The verifier and the diff review judge against them; a role that never saw them
 * plans and builds something else (task 1974, 2026-12-17: the planner wrote that the
 * operator's decisions "were not attached" — they were in Task.constraints).
 */
import { describe, expect, test } from 'bun:test';
import { buildRoleTexts } from './workflow-role-prompts';

const task = {
  title: 'Probe',
  description: null,
  goals: JSON.stringify(['直しの PR が人の手を待たずに出る']),
  constraints: JSON.stringify(['既存のゲートを緩めない', '決定済み:\n(1) 別スクリプトに置く']),
  acceptanceCriteria: JSON.stringify(['テストが通る']),
};

describe('task-info block — goals and constraints', () => {
  test.each(['ja', 'en'] as const)('carries every goal and constraint for %s', (language) => {
    const { taskInfo } = buildRoleTexts(1974, task, language);
    expect(taskInfo).toContain('直しの PR が人の手を待たずに出る');
    expect(taskInfo).toContain('1. 既存のゲートを緩めない');
    expect(taskInfo).toContain('(1) 別スクリプトに置く');
    expect(taskInfo).toContain(language === 'ja' ? '## 制約' : '## Constraints');
    expect(taskInfo).toContain(language === 'ja' ? '## 目的' : '## Goals');
    expect(taskInfo).toContain('テストが通る');
  });

  test('the constraints come before the acceptance criteria', () => {
    const { taskInfo } = buildRoleTexts(1974, task, 'ja');
    expect(taskInfo.indexOf('## 制約')).toBeLessThan(taskInfo.indexOf('## 明示された受入条件'));
  });

  test.each([
    ['missing', {}],
    ['null', { goals: null, constraints: null }],
    ['empty lists', { goals: '[]', constraints: '[]' }],
    ['not JSON', { goals: 'x', constraints: '{' }],
  ])('adds no heading when the fields are %s', (_name, fields) => {
    const { taskInfo } = buildRoleTexts(1, { title: 'Probe', description: null, ...fields }, 'ja');
    expect(taskInfo).not.toContain('## 制約');
    expect(taskInfo).not.toContain('## 目的');
  });
});
