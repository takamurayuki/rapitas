/**
 * viewpoint-shadow-prompt tests
 *
 * Pins the seat section of the instruction and the all-rows check of a reply.
 */
import { describe, expect, test } from 'bun:test';
import { buildSeatPrompt, expectedTargets, parseSeatReply } from './viewpoint-shadow-prompt';

const targets = ['AC1', 'AC2', 'C1'];
const row = (target: string, extra: Record<string, unknown> = {}) => ({
  target,
  verdict: 'ok',
  severity: null,
  summary: 's',
  evidence: 'e',
  ...extra,
});
const all = () => targets.map((t) => row(t));

describe('expectedTargets', () => {
  test('numbers criteria then constraints', () => {
    expect(expectedTargets(['a', 'b'], ['c'])).toEqual(['AC1', 'AC2', 'C1']);
    expect(expectedTargets([], [])).toEqual([]);
    expect(expectedTargets(['a'], undefined)).toEqual(['AC1']);
  });
});

describe('buildSeatPrompt', () => {
  test('appends the seat viewpoint and the target list after the production prompt', () => {
    const p = buildSeatPrompt('BASE PROMPT', 'tests', targets);
    expect(p.startsWith('BASE PROMPT')).toBe(true);
    expect(p).toContain('missing_test');
    expect(p).toContain('AC1, AC2, C1');
    expect(p).not.toContain('logic_error');
  });
});

describe('parseSeatReply', () => {
  test('complete when every target has exactly one row', () => {
    const r = parseSeatReply(JSON.stringify(all()), targets);
    expect(r.outcome).toBe('complete');
    expect(r.rows).toHaveLength(3);
  });

  test('accepts a fenced json block', () => {
    const r = parseSeatReply('```json\n' + JSON.stringify(all()) + '\n```', targets);
    expect(r.outcome).toBe('complete');
  });

  test('marks incomplete on missing duplicate or extra rows', () => {
    expect(parseSeatReply(JSON.stringify([row('AC1'), row('AC2')]), targets).outcome).toBe(
      'incomplete',
    );
    expect(
      parseSeatReply(JSON.stringify([row('AC1'), row('AC1'), row('AC2'), row('C1')]), targets)
        .outcome,
    ).toBe('incomplete');
    expect(parseSeatReply(JSON.stringify([...all(), row('C9')]), targets).outcome).toBe(
      'incomplete',
    );
  });

  test('rejects inconsistent verdict severity', () => {
    const variants = [
      { verdict: 'issue', severity: null },
      { severity: 'minor' },
      { verdict: 'issue', severity: 'huge' },
    ];
    for (const extra of variants) {
      const rows = targets.map((t, i) => (i === 0 ? row(t, extra) : row(t)));
      expect(parseSeatReply(JSON.stringify(rows), targets).outcome).toBe('incomplete');
    }
  });

  test('reads a missing severity on an ok row as null', () => {
    const rows = targets.map((t) => ({ target: t, verdict: 'ok', summary: 's', evidence: 'e' }));
    expect(parseSeatReply(JSON.stringify(rows), targets).outcome).toBe('complete');
  });

  test('marks incomplete on unparsable output', () => {
    expect(parseSeatReply('not json', targets).outcome).toBe('incomplete');
    expect(parseSeatReply('{"target":"AC1"}', targets).outcome).toBe('incomplete');
    expect(parseSeatReply(JSON.stringify(all()).slice(0, -8), targets).outcome).toBe('incomplete');
    expect(parseSeatReply('', targets).outcome).toBe('incomplete');
  });

  test('matches target ids exactly', () => {
    const rows = [row('ＡＣ1'), row('ac2'), row('C1')];
    expect(parseSeatReply(JSON.stringify(rows), targets).outcome).toBe('incomplete');
  });

  test('truncates summary and evidence', () => {
    const long = targets.map((t) =>
      row(t, { summary: 'x'.repeat(900), evidence: 'y'.repeat(2000) }),
    );
    const r = parseSeatReply(JSON.stringify(long), targets);
    expect(r.rows[0].summary).toHaveLength(500);
    expect(r.rows[0].evidence).toHaveLength(1000);
  });
});
