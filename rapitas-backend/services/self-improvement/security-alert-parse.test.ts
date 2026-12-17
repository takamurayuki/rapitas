/**
 * security-alert-parse.test
 *
 * Locks the reading of gh output: pagination, response-shape validation,
 * identifier sanitising, the dedupe marker and the target-theme choice.
 */
import { describe, it, expect } from 'bun:test';
import {
  parseAlerts,
  parseGhPaginated,
  sanitizeToken,
  parseMarker,
  formatMarker,
  isTerminalStatus,
  pickTargetTheme,
} from './security-alert-tasks';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-16T00:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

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

describe('parseGhPaginated', () => {
  it('reads one page and several concatenated pages', () => {
    expect(parseGhPaginated('[]')).toEqual([]);
    expect(parseGhPaginated('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(parseGhPaginated('[{"a":1}]\n[{"a":2},{"a":3}]\n')).toEqual([
      { a: 1 },
      { a: 2 },
      { a: 3 },
    ]);
  });

  it('is not fooled by brackets inside strings', () => {
    expect(parseGhPaginated('[{"m":"] ["}][{"m":"\\"]["}]')).toEqual([{ m: '] [' }, { m: '"][' }]);
  });

  it('rejects anything that is not a sequence of arrays', () => {
    for (const raw of [
      '{}',
      '',
      '  ',
      'null',
      '"x"',
      '[1] {}',
      '{"message":"Not Found"}',
      '[{"a":',
    ]) {
      expect(() => parseGhPaginated(raw)).toThrow();
    }
  });
});

describe('parseAlerts', () => {
  it('empty alerts files nothing', () => {
    expect(parseAlerts('code-scanning', [])).toEqual({ ok: true, alerts: [] });
  });

  it('reads code scanning and dependabot shapes', () => {
    const c = parseAlerts('code-scanning', [codeRaw()]);
    const d = parseAlerts('dependabot', [depRaw()]);
    expect(c.ok && c.alerts[0]).toMatchObject({
      key: 'code-scanning:js/xss',
      location: 'src/a.ts:10',
      severity: 'critical',
    });
    expect(d.ok && d.alerts[0]).toMatchObject({
      key: 'dependabot:lodash@pnpm-lock.yaml',
      fixVersion: '4.17.21',
      severity: 'high',
    });
  });

  it('rejects a response that is not an array or lacks required fields', () => {
    expect(parseAlerts('code-scanning', { message: 'Not Found' }).ok).toBe(false);
    expect(parseAlerts('code-scanning', [{ number: 1 }]).ok).toBe(false);
    expect(parseAlerts('dependabot', [{ number: 1, created_at: 'x' }]).ok).toBe(false);
    expect(parseAlerts('dependabot', [depRaw({ created_at: 'not a date' })]).ok).toBe(false);
  });

  it('normalizes key and strips unsafe chars', () => {
    const r = parseAlerts('code-scanning', [
      codeRaw({ rule: { id: 'JS/ＸＳＳ Inject`$(rm -rf)', security_severity_level: 'high' } }),
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.alerts[0].key).toMatch(/^code-scanning:[a-z0-9._\-/@:]+$/);
    expect(r.alerts[0].key).toContain('js/xss');
    expect(r.alerts[0].label).toMatch(/^[A-Za-z0-9._\-/@:]+$/);
  });

  it('normalizes manifest path separators', () => {
    const r = parseAlerts('dependabot', [
      depRaw({ dependency: { package: { name: 'Lodash' }, manifest_path: 'apps\\web\\bun.lock' } }),
    ]);
    expect(r.ok && r.alerts[0].key).toBe('dependabot:lodash@apps/web/bun.lock');
  });
});

describe('sanitizeToken', () => {
  it('keeps only allowed characters and bounds the length', () => {
    expect(sanitizeToken('a b\n`c`$(d)', 50)).toMatch(/^[A-Za-z0-9._\-/@:]+$/);
    expect(sanitizeToken('x'.repeat(500), 40).length).toBeLessThanOrEqual(40);
    expect(sanitizeToken('a\\b', 10)).toBe('a/b');
  });
});

describe('marker', () => {
  it('round-trips key and generation on the first line', () => {
    const line = formatMarker('dependabot:lodash@a/lock', 2);
    expect(parseMarker(`${line}\nbody`)).toEqual({
      key: 'dependabot:lodash@a/lock',
      generation: 2,
    });
    expect(parseMarker('no marker')).toBeNull();
    expect(parseMarker(null)).toBeNull();
  });
});

describe('isTerminalStatus', () => {
  it('treats done, completed and cancelled as finished', () => {
    for (const s of ['done', 'completed', 'cancelled']) expect(isTerminalStatus(s)).toBe(true);
    for (const s of ['todo', 'draft', 'in_progress', 'blocked']) {
      expect(isTerminalStatus(s)).toBe(false);
    }
  });
});

describe('pickTargetTheme', () => {
  const t = (id: number, repo: string | null, enabled = true) => ({ id, repo, enabled });

  it('picks smallest theme id among enabled themes of the repo', () => {
    expect(pickTargetTheme([t(9, 'o/r'), t(4, 'o/r'), t(2, 'o/other')], 'o/r')).toBe(4);
  });

  it('no enabled theme files nothing', () => {
    expect(pickTargetTheme([], 'o/r')).toBeNull();
    expect(pickTargetTheme([t(1, 'o/r', false)], 'o/r')).toBeNull();
    expect(pickTargetTheme([t(1, null)], 'o/r')).toBeNull();
  });

  it('compares repo names case-insensitively', () => {
    expect(pickTargetTheme([t(1, 'Owner/Repo')], 'owner/repo')).toBe(1);
  });
});
