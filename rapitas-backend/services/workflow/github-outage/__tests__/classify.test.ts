/**
 * github-outage classify — case table
 *
 * Pins the outage / suspected / none decision (task 1731, acceptance 1) as a table: the status
 * page's components and unresolved incidents, the unreadable status API, and the two symptoms
 * (a required run queued with no jobs for 20+ minutes, a head with no run at all for 20+ minutes)
 * together with the cases that must NOT read as a symptom.
 */
import { describe, test, expect } from 'bun:test';
import {
  classifyStatus,
  classifySymptom,
  combineVerdict,
  QUEUED_STUCK_MS,
  NO_RUN_MS,
  type PrProbe,
  type StatusSummary,
  type SymptomMemory,
} from '../classify';

const NOW = Date.parse('2026-12-03T00:00:00Z');
const MIN = 60_000;

const ALL_OPERATIONAL = [
  'Git Operations',
  'Webhooks',
  'API Requests',
  'Issues',
  'Pull Requests',
  'Actions',
  'Packages',
  'Pages',
  'Codespaces',
  'Copilot',
].map((name) => ({ name, status: 'operational' }));

function summary(
  overrides: Record<string, string> = {},
  incidents: StatusSummary['incidents'] = [],
) {
  return {
    components: ALL_OPERATIONAL.map((c) => ({ ...c, status: overrides[c.name] ?? c.status })),
    incidents,
  };
}

function probe(over: Partial<PrProbe> = {}): PrProbe {
  return {
    headSha: 'sha1',
    headRef: 'feature/x',
    baseRef: 'develop',
    repo: 'https://github.com/o/r',
    mergeStateStatus: 'BLOCKED',
    skipCi: false,
    requiredFiles: ['file-size.yml', 'test-lint.yml'],
    requiredRuns: {
      'file-size.yml': [
        {
          databaseId: 1,
          status: 'completed',
          conclusion: 'success',
          createdAt: iso(-30),
          attempt: 1,
          jobCount: 1,
        },
      ],
      'test-lint.yml': [
        {
          databaseId: 2,
          status: 'completed',
          conclusion: 'success',
          createdAt: iso(-30),
          attempt: 1,
          jobCount: 3,
        },
      ],
    },
    anyRunCount: 2,
    ...over,
  };
}

function iso(minutesFromNow: number): string {
  return new Date(NOW + minutesFromNow * MIN).toISOString();
}

const seenLongAgo: SymptomMemory = { headFirstSeenAt: NOW - 21 * MIN, hasRunHistory: true };

function queued(minutesAgo: number, jobCount: number | null) {
  return probe({
    requiredRuns: {
      'file-size.yml': [
        {
          databaseId: 1,
          status: 'completed',
          conclusion: 'success',
          createdAt: iso(-60),
          attempt: 1,
          jobCount: 1,
        },
      ],
      'test-lint.yml': [
        {
          databaseId: 9,
          status: 'queued',
          conclusion: null,
          createdAt: iso(-minutesAgo),
          attempt: 1,
          jobCount,
        },
      ],
    },
  });
}

const noRuns = (over: Partial<PrProbe> = {}) =>
  probe({ requiredRuns: { 'file-size.yml': [], 'test-lint.yml': [] }, anyRunCount: 0, ...over });

describe('classifyStatus + combineVerdict — the acceptance-1 table', () => {
  const cases: {
    name: string;
    status: StatusSummary | null;
    probes: { p: PrProbe | null; m: SymptomMemory }[];
    want: 'outage' | 'suspected' | 'none';
  }[] = [
    {
      name: '1 Actions major_outage',
      status: summary({ Actions: 'major_outage' }),
      probes: [],
      want: 'outage',
    },
    {
      name: '2 only Webhooks degraded',
      status: summary({ Webhooks: 'degraded_performance' }),
      probes: [],
      want: 'outage',
    },
    {
      name: '3 only unrelated components degraded',
      status: summary({ Copilot: 'major_outage', Codespaces: 'degraded_performance' }),
      probes: [],
      want: 'none',
    },
    {
      name: '4 all operational, no relevant incident',
      status: summary(),
      probes: [],
      want: 'none',
    },
    {
      name: '5 all operational but a relevant unresolved incident',
      status: summary({}, [
        { name: 'Disruption', status: 'investigating', components: [{ name: 'Actions' }] },
      ]),
      probes: [],
      want: 'outage',
    },
    {
      name: '5b incident with no components, named after Webhooks',
      status: summary({}, [
        { name: 'Incident with Webhooks and Actions', status: 'investigating', components: [] },
      ]),
      probes: [],
      want: 'outage',
    },
    {
      name: '5c incident with no components, Copilot only',
      status: summary({}, [{ name: 'Copilot is slow', status: 'investigating', components: [] }]),
      probes: [],
      want: 'none',
    },
    {
      name: '6 status API unreadable even with both symptoms',
      status: null,
      probes: [
        { p: queued(25, 0), m: seenLongAgo },
        { p: noRuns(), m: { headFirstSeenAt: NOW - 30 * MIN, hasRunHistory: true } },
      ],
      want: 'none',
    },
    {
      name: '7 operational, required run queued with no jobs for 21 minutes',
      status: summary(),
      probes: [{ p: queued(21, 0), m: seenLongAgo }],
      want: 'suspected',
    },
    {
      name: '7b same but 19 minutes',
      status: summary(),
      probes: [{ p: queued(19, 0), m: seenLongAgo }],
      want: 'none',
    },
    {
      name: '7c same but a job exists',
      status: summary(),
      probes: [{ p: queued(25, 1), m: seenLongAgo }],
      want: 'none',
    },
    {
      name: '8 operational, no run on the head 21 minutes after first seen',
      status: summary(),
      probes: [{ p: noRuns(), m: seenLongAgo }],
      want: 'suspected',
    },
    {
      name: 'counter 1: DIRTY (GitHub runs nothing on a conflict)',
      status: summary(),
      probes: [{ p: noRuns({ mergeStateStatus: 'DIRTY' }), m: seenLongAgo }],
      want: 'none',
    },
    {
      name: 'counter 2: [skip ci] on the head commit',
      status: summary(),
      probes: [{ p: noRuns({ skipCi: true }), m: seenLongAgo }],
      want: 'none',
    },
    {
      name: 'counter 3: nothing ever ran for this PR nor its base',
      status: summary(),
      probes: [{ p: noRuns(), m: { headFirstSeenAt: NOW - 30 * MIN, hasRunHistory: false } }],
      want: 'none',
    },
    {
      name: 'counter 4: the repository has no required workflow',
      status: summary(),
      probes: [{ p: noRuns({ requiredFiles: [] }), m: seenLongAgo }],
      want: 'none',
    },
    {
      name: 'counter 5: the probe failed',
      status: summary(),
      probes: [{ p: null, m: seenLongAgo }],
      want: 'none',
    },
    {
      name: 'counter 6: only a nudge-capped PR shows the symptom',
      status: summary(),
      probes: [{ p: noRuns(), m: { ...seenLongAgo, excluded: 'nudge_cap' } }],
      want: 'none',
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const symptoms = c.probes.map(({ p, m }) => classifySymptom(p, NOW, m));
      expect(combineVerdict(classifyStatus(c.status), symptoms).kind).toBe(c.want);
    });
  }
});

describe('classifySymptom details', () => {
  test('the queued threshold is inclusive at exactly 20 minutes', () => {
    expect(QUEUED_STUCK_MS).toBe(20 * MIN);
    expect(classifySymptom(queued(20, 0), NOW, seenLongAgo).kind).toBe('queued_stuck');
  });

  test('no-run counts from the first sighting of the head, at exactly 20 minutes', () => {
    expect(NO_RUN_MS).toBe(20 * MIN);
    const m = { headFirstSeenAt: NOW - NO_RUN_MS, hasRunHistory: true };
    expect(classifySymptom(noRuns(), NOW, m).kind).toBe('no_runs');
    expect(
      classifySymptom(noRuns(), NOW, { ...m, headFirstSeenAt: m.headFirstSeenAt + 1 }).kind,
    ).toBe('none');
  });

  test('an unknown job count (jobs read failed) is not a symptom', () => {
    expect(classifySymptom(queued(40, null), NOW, seenLongAgo).kind).toBe('unknown');
  });

  test('an all-workflows run count that could not be read is not a symptom', () => {
    expect(classifySymptom(noRuns({ anyRunCount: null }), NOW, seenLongAgo).kind).toBe('unknown');
  });

  test('the outage reasons name the component and the incident', () => {
    const v = classifyStatus(
      summary({ Actions: 'major_outage' }, [
        { name: 'Incident with Actions', components: [{ name: 'Actions' }] },
      ]),
    );
    expect(v.kind).toBe('outage');
    if (v.kind === 'outage') {
      expect(v.reasons.join(' ')).toContain('Actions: major_outage');
      expect(v.reasons.join(' ')).toContain('Incident with Actions');
    }
  });

  test('an empty or malformed summary is unreadable, never outage', () => {
    expect(classifyStatus({} as StatusSummary).kind).toBe('unreadable');
    expect(classifyStatus(null).kind).toBe('unreadable');
  });
});
