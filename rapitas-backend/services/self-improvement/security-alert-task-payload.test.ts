/**
 * security-alert-task-payload.test
 *
 * Pins the acceptance criteria written for code-scanning and dependency
 * alerts, including the path through the job's createTask call.
 */
import { describe, it, expect } from 'bun:test';
import { buildSecurityTaskPayload } from './security-alert-task-payload';
import { runSecurityAlertTaskJob, type SecurityAlertJobDeps } from './security-alert-task-job';
import type { AlertGroup } from './security-alert-tasks';
import type { CreateTaskInput } from '../task/task-mutation.types';

const group = (over: Partial<AlertGroup> = {}): AlertGroup => ({
  key: 'code-scanning:js/xss',
  source: 'code-scanning',
  label: 'js/xss',
  severity: 'high',
  oldestCreatedAt: new Date('2026-11-01T00:00:00.000Z'),
  locations: ['src/a.ts:10'],
  fixVersions: [],
  alertNumbers: [1],
  ...over,
});

describe('buildSecurityTaskPayload acceptance criteria', () => {
  it('code scanning first criterion is checkable during work', () => {
    const [first, second] = buildSecurityTaskPayload(group(), 1, 7).acceptanceCriteria;
    expect(first).not.toContain('再発させない');
    expect(first).toContain('js/xss');
    expect(first).toContain('該当行の差分');
    expect(first).toContain('CI での確認事項として verify.md');
    expect(second).toContain('修正を確かめるテストまたは検査の変更');
  });

  it('code scanning has a closing criterion for already-fixed lines', () => {
    const criteria = buildSecurityTaskPayload(group(), 1, 7).acceptanceCriteria;
    const closing = criteria.find((c) => c.includes('既に直っている'));
    expect(closing).toContain('verify.md に書き');
    expect(closing).toContain('直す対象なし');
    expect(closing).not.toContain('Closes');
  });

  it('code scanning criteria do not depend on location count', () => {
    const one = buildSecurityTaskPayload(group(), 1, 7).acceptanceCriteria;
    const many = buildSecurityTaskPayload(
      group({ locations: ['a.ts:1', 'b.ts:2', 'c.ts:3'] }),
      1,
      7,
    ).acceptanceCriteria;
    expect(many).toEqual(one);
  });

  it('dependabot criteria are unchanged', () => {
    const criteria = buildSecurityTaskPayload(
      group({ source: 'dependabot', label: 'lodash', locations: ['pnpm-lock.yaml'] }),
      1,
      7,
    ).acceptanceCriteria;
    expect(criteria).toEqual([
      '差分が lodash を直る版以上に上げ、ロックファイルに反映している',
      '差分に、修正を確かめるテストまたは検査の変更が含まれる（変更できない根拠がある場合は verify.md に書く）',
    ]);
  });
});

describe('job entrance', () => {
  it('code scanning criteria reach createTask via the job', async () => {
    const created: CreateTaskInput[] = [];
    const now = new Date('2026-12-16T00:00:00.000Z');
    const deps: SecurityAlertJobDeps = {
      now: () => now,
      resolveRepo: async () => 'owner/repo',
      listEnabledThemes: async () => [{ id: 7, workingDirectory: '/w' }],
      fetchAlerts: async (_repo, source) =>
        source === 'code-scanning'
          ? [
              {
                number: 1,
                created_at: new Date(now.getTime() - 26 * 86400000).toISOString(),
                rule: { id: 'js/xss', security_severity_level: 'critical' },
                most_recent_instance: { location: { path: 'src/a.ts', start_line: 10 } },
              },
            ]
          : [],
      listSecurityTasks: async () => [],
      createTask: async (input) => {
        created.push(input);
        return { id: 1 };
      },
      readDevelopFile: async () => {
        throw new Error('origin/develop is not available');
      },
    };
    await runSecurityAlertTaskJob(deps);
    const criteria = (created[0] as { acceptanceCriteria?: string[] }).acceptanceCriteria ?? [];
    expect(criteria.join('\n')).not.toContain('再発させない');
    expect(criteria.join('\n')).toContain('CI での確認事項として verify.md');
  });
});
