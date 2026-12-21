/**
 * verifier-reuse-table-section
 *
 * Pins when the verifier's first instruction carries the table of commands the
 * self-verification already ran and passed (and the ban on re-running exactly those),
 * and when it does not: failed / undecidable checks, a job whose code changed afterwards,
 * and commands the job never ran. The acceptance criteria text is never read.
 */
import { expect, mock, test } from 'bun:test';
import type { ReuseJob } from './verifier-reuse-table-section';

let stored: unknown = null;
let lookupFails = false;
mock.module('./verification-job-store', () => ({
  getJobByRunId: async () => {
    if (lookupFails) throw new Error('events down');
    return stored;
  },
}));

let currentKey: string | null = 'fp-1';
let keyFails = false;
mock.module('./verification-job-runner', () => ({
  buildCacheInputs: async () => ({}),
  computeVerificationCacheKey: async () => {
    if (keyFails) throw new Error('git down');
    return currentKey;
  },
}));

const mod = await import('./verifier-reuse-table-section');
const { buildReuseSection, jobReuseTableSection } = mod;

type Checks = NonNullable<ReuseJob['checks']>;
type Commands = NonNullable<ReuseJob['commands']>;

const passingChecks = [
  { name: 'lint', ran: true, ok: true, errorCount: 0 },
  { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42, failedCount: 0 },
] as Checks;

const cmd = (check: string | undefined, command: string, over: Partial<Commands[number]> = {}) =>
  ({
    command,
    cwd: '/wt',
    exitCode: 0,
    signal: null,
    status: 'exited',
    check,
    ...over,
  }) as Commands[number];

const ranCommands: Commands = [
  cmd('lint', 'bunx eslint services/a.ts'),
  cmd('typecheck', 'bunx tsc --noEmit'),
  cmd('test', 'bun test --isolate services/a.test.ts'),
];

const job = (over: Partial<ReuseJob> = {}): ReuseJob => ({
  runId: 'run-abc',
  status: 'completed',
  fingerprintAtFinish: 'fp-1',
  currentFingerprint: 'fp-1',
  checks: passingChecks,
  commands: ranCommands,
  ...over,
});

const rows = (out: string) =>
  out
    .split('\n')
    .filter((l) => /^\| (?!---)/.test(l))
    .slice(1);

test('場面1: 実行したコマンドごとに名前・件数・runId の表と、走らせ直さない指示が入る', () => {
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job(), language);
    expect(out).toContain('| lint | `/wt` | `bunx eslint services/a.ts` | 0 errors | run-abc |');
    expect(out).toContain('| typecheck | `/wt` | `bunx tsc --noEmit` | 0 errors | run-abc |');
    expect(out).toContain(
      '| test | `/wt` | `bun test --isolate services/a.test.ts` | passed 42 | run-abc |',
    );
    expect(out).toMatch(language === 'ja' ? /走らせ直さ/ : /do not re-run/i);
    expect(out).toMatch(/verify\.md/);
    expect(out).toContain('`run-abc`');
  }
});

test('場面3: adds no table when the run is unverifiable', () => {
  for (const language of ['ja', 'en'] as const) {
    expect(buildReuseSection(job({ unverifiable: true }), language)).toBe('');
  }
});

test('adds no table for a job that did not complete', () => {
  for (const status of ['failed', 'running', 'interrupted'] as const) {
    expect(buildReuseSection(job({ status }), 'en')).toBe('');
  }
});

test('returns empty when no check passed', () => {
  expect(buildReuseSection(job({ checks: [] }), 'en')).toBe('');
  expect(buildReuseSection(job({ checks: undefined }), 'en')).toBe('');
  const failing = [{ name: 'lint', ran: true, ok: false, errorCount: 3 }] as Checks;
  expect(buildReuseSection(job({ checks: failing }), 'en')).toBe('');
});

test('場面2: does not mark a failed check as passed', () => {
  const checks = [
    { name: 'lint', ran: true, ok: false, errorCount: 2 },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  ] as Checks;
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job({ checks }), language);
    expect(out).not.toContain('bunx eslint');
    expect(out).toContain('bunx tsc --noEmit');
    expect(out).toMatch(
      language === 'ja' ? /lint.*自分で走らせ/ : /lint[\s\S]*run [^\n]*yourself/i,
    );
  }
});

test('leaves out indeterminate, not-executed and undecidable checks', () => {
  const checks = [
    { name: 'lint', ran: true, ok: true, errorCount: 0, indeterminate: true },
    { name: 'format', ran: true, ok: true, errorCount: 0, notExecuted: true },
    { name: 'docs-drift', ran: true, ok: true, errorCount: 0, noMeans: true },
    { name: 'file-size', ran: true, ok: true, errorCount: 0, unverifiable: true },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
  ] as Checks;
  const commands = [
    cmd('lint', 'L'),
    cmd('format', 'F'),
    cmd('docs-drift', 'D'),
    cmd('file-size', 'S'),
    cmd('typecheck', 'T'),
  ];
  const out = buildReuseSection(job({ checks, commands }), 'en');
  expect(rows(out).map((r) => r.split('|')[1]?.trim())).toEqual(['typecheck']);
});

test('leaves out advisory, scope and acceptance checks', () => {
  const checks = [
    { name: 'scope', ran: true, ok: true, errorCount: 0 },
    { name: 'acceptance', ran: true, ok: true, errorCount: 0 },
    { name: 'secret', ran: true, ok: true, errorCount: 0, advisory: true },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
  ] as Checks;
  const commands = [
    cmd('scope', 'x'),
    cmd('acceptance', 'y'),
    cmd('secret', 'z'),
    cmd('lint', 'L'),
  ];
  const out = buildReuseSection(job({ checks, commands }), 'en');
  expect(rows(out).map((r) => r.split('|')[1]?.trim())).toEqual(['lint']);
});

test('場面4: lists only commands the job ran, and says the others are yours to run', () => {
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job(), language);
    expect(rows(out)).toHaveLength(3);
    expect(out).not.toContain('pnpm build');
    expect(out).toMatch(
      language === 'ja'
        ? /表に無いコマンドは.*検証役が自分で走らせる/
        : /not in the table[^\n]*you run/i,
    );
  }
});

test('場面4: the criteria text is never read', () => {
  // The only exports are the two entry points: no naming / criteria parsing is left.
  expect(Object.keys(mod).sort()).toEqual(['buildReuseSection', 'jobReuseTableSection']);
  expect(buildReuseSection.length).toBe(2);
});

test('lists only commands that exited 0 on this check', () => {
  const commands = [
    cmd('lint', 'ok-lint'),
    cmd('lint', 'bad-exit', { exitCode: 1 }),
    cmd('lint', 'killed', { exitCode: null, signal: 'SIGTERM' }),
    cmd('lint', 'timed', { timedOut: true }),
    cmd('lint', 'still', { status: 'running', exitCode: null }),
    cmd('lint', 'nospawn', { status: 'spawn_failed', exitCode: null }),
    cmd(undefined, 'unattributed'),
    cmd('changed-files', 'git diff'),
  ];
  const out = buildReuseSection(job({ commands }), 'en');
  expect(out).toContain('`ok-lint`');
  for (const bad of [
    'bad-exit',
    'killed',
    'timed',
    'still',
    'nospawn',
    'unattributed',
    'git diff',
  ]) {
    expect(out).not.toContain(bad);
  }
});

test('hands over nothing when a passed check has no recorded command', () => {
  expect(buildReuseSection(job({ commands: [] }), 'en')).toBe('');
  expect(buildReuseSection(job({ commands: undefined }), 'en')).toBe('');
  const out = buildReuseSection(job({ commands: [cmd('typecheck', 'T')] }), 'en');
  expect(rows(out)).toHaveLength(1);
  expect(out).not.toMatch(/\| lint \|/);
});

test('lists a command once per directory, exactly as it ran', () => {
  const commands = [
    cmd('lint', 'bun test "a  b.ts"'),
    cmd('lint', 'bun test "a  b.ts"'),
    cmd('lint', 'bun test "a b.ts"'),
    cmd('lint', 'bun test "a b.ts"', { cwd: '/other' }),
  ];
  const out = buildReuseSection(job({ commands }), 'en');
  expect(rows(out)).toHaveLength(3);
  expect(out).toContain('| lint | `/wt` | `bun test "a  b.ts"` |');
  expect(out).toContain('| lint | `/wt` | `bun test "a b.ts"` |');
  expect(out).toContain('| lint | `/other` | `bun test "a b.ts"` |');
});

test('leaves out a command that a table cell cannot show unchanged', () => {
  const odd = ['a | b', 'a\nb', 'a\tb', 'a `b`', ' a', 'a ', 'x'.repeat(201), ''];
  const commands = [...odd.map((c) => cmd('lint', c)), cmd('lint', 'ok', { cwd: '/w|t' })];
  expect(buildReuseSection(job({ commands }), 'en')).toBe('');
  const shown = buildReuseSection(
    job({ commands: [...commands, cmd('lint', 'x'.repeat(200))] }),
    'en',
  );
  expect(rows(shown)).toHaveLength(1);
  expect(shown).toContain('x'.repeat(200));
});

test('ja and en judge the same rows', () => {
  const checks = [
    { name: 'lint', ran: true, ok: false, errorCount: 1 },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 5 },
    { name: 'format', ran: true, ok: true, errorCount: 0, indeterminate: true },
  ] as Checks;
  const commands = [cmd('lint', 'L'), cmd('typecheck', 'T'), cmd('test', 'X'), cmd('format', 'F')];
  const first = (s: string) => rows(s).map((l) => l.split('|').slice(1, 4).join('|'));
  const ja = buildReuseSection(job({ checks, commands }), 'ja');
  const en = buildReuseSection(job({ checks, commands }), 'en');
  expect(first(ja)).toEqual(first(en));
  expect(first(en)).toEqual([' typecheck | `/wt` | `T` ', ' test | `/wt` | `X` ']);
});

test('lists a check name once, and never as passed when another row of it failed or did not run', () => {
  const checks = [
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 4 },
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 6 },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
    { name: 'lint', ran: true, ok: false, errorCount: 2 },
    { name: 'typecheck', ran: true, ok: true, errorCount: 0 },
    { name: 'typecheck', ran: false, ok: true, errorCount: 0 },
  ] as Checks;
  for (const language of ['ja', 'en'] as const) {
    const out = buildReuseSection(job({ checks }), language);
    expect(out.match(/\| test \|/g)).toHaveLength(1);
    expect(out).not.toContain('bunx eslint');
    expect(out).not.toContain('bunx tsc');
  }
});

test('does not cite a test check that passed zero tests', () => {
  const checks = [
    { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 0 },
    { name: 'lint', ran: true, ok: true, errorCount: 0 },
  ] as Checks;
  const out = buildReuseSection(job({ checks }), 'en');
  expect(out).not.toContain('bun test');
  expect(out).toContain('bunx eslint');
});

const fresh = () => ({ ...job(), currentFingerprint: undefined });

test('returns empty when the job record is missing or unreadable', async () => {
  stored = null;
  lookupFails = false;
  currentKey = 'fp-1';
  keyFails = false;
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toBe('');
  stored = fresh();
  lookupFails = true;
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toBe('');
  lookupFails = false;
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toContain('| test |');
});

test('adds no table when the fingerprint changed after the job finished', async () => {
  stored = fresh();
  currentKey = 'fp-2';
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toBe('');
  expect(buildReuseSection(job({ currentFingerprint: 'fp-2' }), 'ja')).toBe('');
  currentKey = 'fp-1';
});

test('adds no table when the finish fingerprint is missing', async () => {
  for (const fingerprintAtFinish of [null, undefined]) {
    expect(buildReuseSection(job({ fingerprintAtFinish }), 'en')).toBe('');
  }
  stored = { ...fresh(), fingerprintAtFinish: null };
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toBe('');
});

test('adds no table when the current fingerprint cannot be computed', async () => {
  stored = fresh();
  keyFails = true;
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toBe('');
  keyFails = false;
  currentKey = null;
  expect(await jobReuseTableSection(1, 'run-abc', 'en', '/wt')).toBe('');
  currentKey = 'fp-1';
  expect(buildReuseSection(job({ currentFingerprint: undefined }), 'en')).toBe('');
});
