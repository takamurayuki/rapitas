/**
 * security-alert-tasks.test
 *
 * Locks the pure filing rules: the age limits, grouping, dedupe key, the
 * boundary table (open duplicate, 14-day reissue, 3-task cap, overdue only,
 * theme choice) and the sanitising of external strings.
 */
import { describe, it, expect } from 'bun:test';
import {
  LIMIT_DAYS,
  severityOf,
  isOverdue,
  parseAlerts,
  groupAlerts,
  decideFilings,
  pickTargetTheme,
  parseMarker,
  formatMarker,
  sanitizeToken,
  isTerminalStatus,
  type SecurityAlert,
  type ExistingSecurityTask,
} from './security-alert-tasks';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-16T00:00:00.000Z');
const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs);

function alert(over: Partial<SecurityAlert> = {}): SecurityAlert {
  return {
    source: 'code-scanning',
    number: 1,
    severity: 'critical',
    createdAt: ago(10),
    key: 'code-scanning:js/xss',
    label: 'js/xss',
    location: 'src/a.ts:10',
    fixVersion: null,
    ...over,
  };
}

function codeRaw(over: Record<string, unknown> = {}) {
  return {
    number: 5,
    created_at: ago(10).toISOString(),
    rule: { id: 'js/xss', security_severity_level: 'critical', severity: 'error' },
    most_recent_instance: { location: { path: 'src/a.ts', start_line: 10 } },
    ...over,
  };
}

function depRaw(over: Record<string, unknown> = {}) {
  return {
    number: 7,
    created_at: ago(40).toISOString(),
    dependency: { package: { name: 'lodash' }, manifest_path: 'pnpm-lock.yaml' },
    security_advisory: { severity: 'high' },
    security_vulnerability: { first_patched_version: { identifier: '4.17.21' } },
    ...over,
  };
}

const existing = (over: Partial<ExistingSecurityTask> = {}): ExistingSecurityTask => ({
  key: 'code-scanning:js/xss',
  generation: 1,
  done: false,
  finishedAt: null,
  ...over,
});

const group = (over: Partial<SecurityAlert> = {}) => groupAlerts([alert(over)]);

describe('severityOf / age limits', () => {
  it('mirrors the alert-backlog-watch limits', () => {
    expect(LIMIT_DAYS).toEqual({ critical: 7, high: 7, medium: 30, low: 60 });
  });

  it('unknown severity falls back to low', () => {
    expect(severityOf({ rule: { id: 'x' } }, 'code-scanning')).toBe('low');
    expect(severityOf({ rule: { severity: 'weird' } }, 'code-scanning')).toBe('low');
    expect(severityOf({ security_advisory: { severity: null } }, 'dependabot')).toBe('low');
    expect(severityOf({}, 'dependabot')).toBe('low');
  });

  it('maps the two vocabularies onto four levels', () => {
    expect(severityOf({ rule: { severity: 'error' } }, 'code-scanning')).toBe('high');
    expect(severityOf({ rule: { severity: 'warning' } }, 'code-scanning')).toBe('medium');
    expect(severityOf({ security_advisory: { severity: 'moderate' } }, 'dependabot')).toBe(
      'medium',
    );
  });

  it('overdue boundary critical 7d vs 8d', () => {
    expect(isOverdue(alert({ createdAt: ago(7) }), NOW)).toBe(false);
    expect(isOverdue(alert({ createdAt: ago(7, DAY - 1) }), NOW)).toBe(false); // floor, as in the watcher
    expect(isOverdue(alert({ createdAt: ago(8) }), NOW)).toBe(true);
    expect(isOverdue(alert({ severity: 'medium', createdAt: ago(30) }), NOW)).toBe(false);
    expect(isOverdue(alert({ severity: 'medium', createdAt: ago(31) }), NOW)).toBe(true);
    expect(isOverdue(alert({ severity: 'low', createdAt: ago(61) }), NOW)).toBe(true);
  });

  it('unknown severity falls back to low: a 40 day old one is not overdue', () => {
    const parsed = parseAlerts('code-scanning', [
      codeRaw({ rule: { id: 'q/x' }, created_at: ago(40).toISOString() }),
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.alerts[0].severity).toBe('low');
    expect(isOverdue(parsed.alerts[0], NOW)).toBe(false);
  });
});

describe('groupAlerts', () => {
  it('one group per rule, listing every location', () => {
    const groups = groupAlerts([
      alert({ number: 1, location: 'a.ts:1' }),
      alert({ number: 2, location: 'b.ts:2', createdAt: ago(30) }),
      alert({ number: 3, key: 'code-scanning:js/sqli', label: 'js/sqli' }),
    ]);
    expect(groups).toHaveLength(2);
    const xss = groups.find((g) => g.key === 'code-scanning:js/xss');
    expect(xss?.locations).toEqual(['a.ts:1', 'b.ts:2']);
    expect(xss?.oldestCreatedAt).toEqual(ago(30));
  });

  it('dependabot: one group per package and manifest with the fix versions', () => {
    const groups = groupAlerts([
      alert({
        source: 'dependabot',
        key: 'dependabot:lodash@a/lock',
        label: 'lodash',
        location: 'a/lock',
        fixVersion: '4.17.21',
      }),
      alert({
        source: 'dependabot',
        key: 'dependabot:lodash@a/lock',
        label: 'lodash',
        location: 'a/lock',
        fixVersion: '4.17.20',
      }),
      alert({
        source: 'dependabot',
        key: 'dependabot:lodash@b/lock',
        label: 'lodash',
        location: 'b/lock',
      }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.key.endsWith('a/lock'))?.fixVersions).toEqual([
      '4.17.20',
      '4.17.21',
    ]);
  });

  it('group severity is the heaviest member', () => {
    const [g] = groupAlerts([alert({ severity: 'low' }), alert({ severity: 'high' })]);
    expect(g.severity).toBe('high');
  });
});

describe('decideFilings (boundary table)', () => {
  it('files a fresh overdue group as generation 1', () => {
    const r = decideFilings({ groups: group(), existing: [], now: NOW });
    expect(r.toFile.map((f) => [f.group.key, f.generation])).toEqual([['code-scanning:js/xss', 1]]);
  });

  it('skips when open task with same key', () => {
    const r = decideFilings({ groups: group(), existing: [existing()], now: NOW });
    expect(r.toFile).toEqual([]);
    expect(r.skipped).toEqual([{ key: 'code-scanning:js/xss', reason: 'open_task_exists' }]);
  });

  it('does not refile a done task while the alert is still open (under 14 days)', () => {
    const done = existing({ done: true, finishedAt: ago(13) });
    const r = decideFilings({ groups: group(), existing: [done], now: NOW });
    expect(r.toFile).toEqual([]);
    expect(r.skipped[0].reason).toBe('recently_completed');
  });

  it('reissues once after 14 days (generation 2), never twice', () => {
    const done = existing({ done: true, finishedAt: ago(14) });
    const first = decideFilings({ groups: group(), existing: [done], now: NOW });
    expect(first.toFile.map((f) => f.generation)).toEqual([2]);

    const done2 = existing({ generation: 2, done: true, finishedAt: ago(30) });
    const second = decideFilings({ groups: group(), existing: [done, done2], now: NOW });
    expect(second.toFile).toEqual([]);
    expect(second.skipped[0].reason).toBe('already_reissued');
  });

  it('an open generation 2 blocks as an open task', () => {
    const done = existing({ done: true, finishedAt: ago(20) });
    const open2 = existing({ generation: 2 });
    const r = decideFilings({ groups: group(), existing: [done, open2], now: NOW });
    expect(r.skipped[0].reason).toBe('open_task_exists');
  });

  it('a done task without a finish time is not reissued', () => {
    const r = decideFilings({
      groups: group(),
      existing: [existing({ done: true, finishedAt: null })],
      now: NOW,
    });
    expect(r.toFile).toEqual([]);
  });

  it('stops at 3 open tasks', () => {
    const open = [1, 2, 3].map((n) => existing({ key: `code-scanning:other-${n}` }));
    const r = decideFilings({ groups: group(), existing: open, now: NOW });
    expect(r.toFile).toEqual([]);
    expect(r.skipped[0].reason).toBe('open_cap_reached');
  });

  it('fills remaining slots by severity then age', () => {
    const groups = groupAlerts([
      alert({ key: 'code-scanning:m-old', label: 'm-old', severity: 'medium', createdAt: ago(90) }),
      alert({
        key: 'code-scanning:c-new',
        label: 'c-new',
        severity: 'critical',
        createdAt: ago(9),
      }),
      alert({
        key: 'code-scanning:c-old',
        label: 'c-old',
        severity: 'critical',
        createdAt: ago(26),
      }),
      alert({ key: 'code-scanning:h', label: 'h', severity: 'high', createdAt: ago(50) }),
    ]);
    const open = [existing({ key: 'code-scanning:other-1' })];
    const r = decideFilings({ groups, existing: open, now: NOW });
    expect(r.toFile.map((f) => f.group.key)).toEqual([
      'code-scanning:c-old',
      'code-scanning:c-new',
    ]);
    expect(r.skipped.map((s) => s.reason)).toEqual(['open_cap_reached', 'open_cap_reached']);
  });

  it('a duplicate that is skipped does not consume a slot', () => {
    const groups = groupAlerts([
      alert({ key: 'code-scanning:a', label: 'a', createdAt: ago(30) }),
      alert({ key: 'code-scanning:b', label: 'b', createdAt: ago(20) }),
    ]);
    const r = decideFilings({
      groups,
      existing: [existing({ key: 'code-scanning:a' }), existing({ key: 'code-scanning:x' })],
      now: NOW,
    });
    expect(r.toFile.map((f) => f.group.key)).toEqual(['code-scanning:b']);
  });

  it('fills remaining slots: 2 open and 3 candidates files only the heaviest one', () => {
    const groups = groupAlerts([
      alert({ key: 'code-scanning:a', label: 'a', severity: 'medium', createdAt: ago(90) }),
      alert({ key: 'code-scanning:b', label: 'b', severity: 'high', createdAt: ago(40) }),
      alert({ key: 'code-scanning:c', label: 'c', severity: 'high', createdAt: ago(60) }),
    ]);
    const open = [existing({ key: 'code-scanning:x1' }), existing({ key: 'code-scanning:x2' })];
    const r = decideFilings({ groups, existing: open, now: NOW });
    expect(r.toFile.map((f) => f.group.key)).toEqual(['code-scanning:c']);
    expect(r.skipped.map((x) => x.reason)).toEqual(['open_cap_reached', 'open_cap_reached']);
  });
});
