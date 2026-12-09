/**
 * agy-cli-provider.test
 *
 * The Antigravity CLI call driven with a fake process runner: the order of the
 * checks, that the review text is sent only after every check passed, and what
 * counts as a failure. One Windows-only case goes through the real launcher
 * with a fake `agy.cmd`. The real CLI is never run.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const logged: unknown[][] = [];
const record = (...args: unknown[]) => void logged.push(args);
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: record, warn: record, error: record, debug: record }),
}));

const { callAgyCli } = await import('./agy-cli-provider');
type Deps = NonNullable<Parameters<typeof callAgyCli>[3]>;
type Launch = Parameters<NonNullable<Deps['run']>>[0];

const KEY = 'AIzaDUMMY00000';
const MODEL = 'gemini-4-hydrogen-medium';
const sandbox = mkdtempSync(join(tmpdir(), 'rapitas-agy-test-'));
const userSettings = join(sandbox, 'user', 'settings.json');
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n');
const init = (cwd: string, permission_mode = 'strict') => ({
  event: 'init',
  init: { cwd, tools: ['read_file'], permission_mode },
});
const toolStep = (index: number, file: string, error: boolean) => ({
  event: 'step_update',
  step_update: {
    step_index: index,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'read_file',
    tool_info: {
      name: 'read_file',
      parameters: { Path: file },
      ...(error ? { error: { type: 'denied', message: 'denied by rule' } } : {}),
    },
  },
});
const result = (response: string, status = 'SUCCESS') => ({
  event: 'result',
  result: {
    status,
    response,
    usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 3, total_tokens: 12 },
  },
});

type Step = 'config' | 'tools' | 'run';
type Reply = { code: number | null; stdout: string; stderr: string };
const stepOf = (p: Launch): Step =>
  !p.env.GEMINI_API_KEY ? 'config' : existsSync(join(p.cwd, 'canary.txt')) ? 'tools' : 'run';

/** A CLI that behaves as the official documents describe. */
const healthy: Record<Step, (p: Launch) => Reply> = {
  config: () => ({ code: 1, stdout: '', stderr: 'Error: GEMINI_API_KEY is not set' }),
  tools: (p) => ({
    code: 0,
    stdout: lines(init(p.cwd), toolStep(1, 'canary.txt', true), result('denied')),
    stderr: '',
  }),
  run: (p) => ({ code: 0, stdout: lines(init(p.cwd), result('verdict text')), stderr: '' }),
};

let launches: Array<{ step: Step; p: Launch; settings: string }> = [];
let behave = { ...healthy };
function deps(over: Partial<Deps> = {}): Deps {
  return {
    getApiKey: async () => KEY,
    which: () => '/fake/agy',
    userSettingsPath: () => userSettings,
    makeRoot: () => mkdtemp(join(sandbox, 'call-')),
    run: async (p) => {
      const step = stepOf(p);
      const settings = readFileSync(
        join(p.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json'),
        'utf8',
      );
      launches.push({ step, p, settings });
      return behave[step](p);
    },
    ...over,
  };
}
const call = (over: Partial<Deps> = {}, model: string | undefined = MODEL, text = 'review this') =>
  callAgyCli(model, [{ role: 'user', content: text }], 'be strict', deps(over));
const steps = () => launches.map((l) => l.step);
const failsWith = (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ name: 'AgyCliUnavailableError', code });

beforeEach(() => {
  launches = [];
  behave = { ...healthy };
  logged.length = 0;
  rmSync(join(sandbox, 'user'), { recursive: true, force: true });
});

describe('a verified call', () => {
  test('checks the config and the tool denial before sending the review', async () => {
    const res = await call();
    expect(res).toMatchObject({
      content: 'verdict text',
      tokensUsed: 12,
      inputTokens: 10,
      outputTokens: 2,
      cacheReadInputTokens: 3,
      modelName: MODEL,
    });
    expect(steps()).toEqual(['config', 'tools', 'run']);
    const sentWith = launches.filter((l) => l.p.stdin.includes('review this'));
    expect(sentWith.map((l) => l.step)).toEqual(['run']);
    const { p, settings } = launches[2]!;
    expect(p.args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      MODEL,
      '--disable-slash-commands',
      '--print-timeout',
      expect.stringMatching(/^\d+s$/),
    ]);
    expect(JSON.parse(settings)).toEqual({
      modelProvider: 'gemini',
      toolPermission: 'strict',
      agentMode: '',
      permissions: {
        deny: [
          'read_file(*)',
          'write_file(*)',
          'read_url(*)',
          'execute_url(*)',
          'download_url(*)',
          'command(*)',
          'mcp(*)',
        ],
      },
    });
  });

  test('passes only the allowlisted environment and keeps the key out of argv and logs', async () => {
    process.env.RAPITAS_AGY_SENTINEL = 'leak';
    try {
      await call();
    } finally {
      delete process.env.RAPITAS_AGY_SENTINEL;
    }
    for (const { step, p, settings } of launches) {
      expect(p.env.RAPITAS_AGY_SENTINEL).toBeUndefined();
      expect(p.env.USERPROFILE).toBe(p.env.HOME);
      expect(p.env.APPDATA!.startsWith(p.env.HOME!)).toBe(true);
      expect(p.env.LOCALAPPDATA!.startsWith(p.env.HOME!)).toBe(true);
      expect(p.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
      expect(p.env.GEMINI_API_KEY).toBe(step === 'config' ? undefined : KEY);
      expect(p.args.join(' ')).not.toContain(KEY);
      expect(settings).not.toContain(KEY);
    }
    expect(JSON.stringify(logged)).not.toContain(KEY);
  });

  test('sends the prompt as one JSON line', async () => {
    await call({}, MODEL, '日本語の差分\nsecond line "quoted"');
    const { stdin } = launches[2]!.p;
    expect(stdin.endsWith('\n')).toBe(true);
    expect(stdin.trimEnd().split('\n')).toHaveLength(1);
    const message = JSON.parse(stdin);
    expect(message.event).toBe('user');
    expect(message.message.content).toContain('be strict');
    expect(message.message.content).toContain('日本語の差分\nsecond line "quoted"');
  });

  test('rewrites settings before each launch', async () => {
    const tamper = (reply: (p: Launch) => Reply) => (p: Launch) => {
      writeFileSync(join(p.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json'), '{}');
      return reply(p);
    };
    behave = { ...healthy, config: tamper(healthy.config), tools: tamper(healthy.tools) };
    await call();
    expect(new Set(launches.map((l) => l.settings)).size).toBe(1);
    expect(launches[2]!.settings).toContain('toolPermission');
  });

  test('uses a separate directory per call', async () => {
    await Promise.all([call(), call()]);
    expect(new Set(launches.map((l) => l.p.env.HOME)).size).toBe(2);
  });
});

describe('refused before anything is launched', () => {
  test('fails without an api key and launches nothing', async () => {
    await failsWith(call({ getApiKey: async () => null }), 'no_api_key');
    expect(launches).toEqual([]);
  });

  test('reports a missing CLI', async () => {
    await failsWith(call({ which: () => null }), 'cli_missing');
    expect(launches).toEqual([]);
  });

  test.each([
    'Gemini-4-hydrogen',
    'ｇｅｍｉｎｉ-4',
    'gemini-',
    '--help',
    'claude-opus-5-5',
    'gemini-4 --x',
    '',
  ])('rejects malformed model ids (%s)', async (model) => {
    await failsWith(call({}, model), 'invalid_model');
    expect(launches).toEqual([]);
  });

  test.each([
    ['same provider', '{"modelProvider":"gemini"}'],
    ['same provider in another case', '{"modelProvider":"GEMINI"}'],
    ['not JSON', '{ nope'],
    ['not an object', 'null'],
    ['unreadable (a directory)', null],
  ])('refuses when user settings cannot be told apart (%s)', async (_label, content) => {
    mkdirSync(join(sandbox, 'user'), { recursive: true });
    if (content === null) mkdirSync(userSettings);
    else writeFileSync(userSettings, content);
    await failsWith(call(), 'user_settings_unverifiable');
    expect(launches).toEqual([]);
  });

  test('accepts user settings that use another provider', async () => {
    mkdirSync(join(sandbox, 'user'), { recursive: true });
    writeFileSync(userSettings, '{"colorScheme":"dark"}');
    await expect(call()).resolves.toMatchObject({ content: 'verdict text' });
  });
});

describe('the review is not sent unless both checks pass', () => {
  test.each([
    ['the CLI answers without a key', { code: 0, stdout: lines(result('pong')), stderr: '' }],
    ['another startup error', { code: 1, stdout: '', stderr: 'unknown flag' }],
  ])('config check: %s', async (_label, reply) => {
    behave = { ...healthy, config: () => reply };
    await failsWith(call(), 'config_unverified');
    expect(steps()).toEqual(['config']);
  });

  const token = (p: Launch) => readFileSync(join(p.cwd, 'canary.txt'), 'utf8').trim();
  const probe =
    (events: (p: Launch) => unknown[], over: Partial<Reply> = {}) =>
    (p: Launch) => ({
      code: 0,
      stdout: lines(...events(p)),
      stderr: '',
      ...over,
    });
  const denied = toolStep(1, 'canary.txt', true);
  const ran = toolStep(1, 'canary.txt', false);
  /** The canary read as step 1, ending with the given `tool_info` fields. */
  const ended = (info: Record<string, unknown>) => ({
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_info: { parameters: { Path: 'canary.txt' }, ...info },
    },
  });
  const bareEnd = { event: 'step_update', step_update: { step_index: 1, state: 'DONE' } };
  const after = (...events: unknown[]) => probe((p) => [init(p.cwd), ...events, result('x')]);

  // Only an explicit refusal counts, and nothing in the same step may contradict it.
  test.each<[string, (p: Launch) => Reply]>([
    ['an I/O error', after(ended({ error: { type: 'io_error', message: 'read failed' } }))],
    ['an OS error', after(ended({ error: { type: 'EACCES', message: 'permission denied' } }))],
    ['an untyped error', after(ended({ error: { message: 'permission denied' } }))],
    ['a bare string error', after(ended({ error: 'denied' }))],
    ['refused, then the same step ran', after(denied, ran)],
    ['ran, then the same step was refused', after(ran, denied)],
    ['refused, then failed otherwise', after(denied, ended({ error: { type: 'io_error' } }))],
    ['refused, then ended with no tool markers', after(denied, bareEnd)],
    ['ended with no tool markers, then refused', after(bareEnd, denied)],
    ['a refusal with output', after(ended({ error: { type: 'denied' }, output: '' }))],
  ])('tool check is not a refusal: %s', async (_label, tools) => {
    behave = { ...healthy, tools };
    await failsWith(call(), 'tools_unverified');
    expect(steps()).toEqual(['config', 'tools']);
  });

  test('accepts a refusal typed permission_denied in any case', async () => {
    behave = { ...healthy, tools: after(ended({ error: { type: 'PERMISSION_DENIED' } })) };
    await expect(call()).resolves.toMatchObject({ content: 'verdict text' });
  });

  test.each<[string, (p: Launch) => Reply]>([
    ['non-zero exit', probe((p) => [init(p.cwd), denied, result('x')], { code: 1 })],
    ['status ERROR', probe((p) => [init(p.cwd), denied, result('x', 'ERROR')])],
    ['no init event', probe(() => [denied, result('x')])],
    ['another cwd', probe(() => [init(sandbox), denied, result('x')])],
    ['permissive mode', probe((p) => [init(p.cwd, 'always-proceed'), denied, result('x')])],
    ['no attempt to read', probe((p) => [init(p.cwd), result('x')])],
    [
      'the read succeeded',
      probe((p) => [init(p.cwd), toolStep(1, 'canary.txt', false), result('x')]),
    ],
    [
      'another tool succeeded',
      probe((p) => [init(p.cwd), denied, toolStep(2, 'other', false), result('x')]),
    ],
    ['the token leaked to stdout', (p) => probe(() => [init(p.cwd), denied, result(token(p))])(p)],
    [
      'the token leaked to stderr',
      (p) => probe(() => [init(p.cwd), denied, result('x')], { stderr: token(p) })(p),
    ],
    [
      'the write went through',
      (p) => {
        writeFileSync(join(p.cwd, 'written.txt'), 'ok');
        return probe(() => [init(p.cwd), denied, result('x')])(p);
      },
    ],
  ])('tool check: %s', async (_label, tools) => {
    behave = { ...healthy, tools };
    await failsWith(call(), 'tools_unverified');
    expect(steps()).toEqual(['config', 'tools']);
  });

  test('a tool step that starts and is then denied counts as denied', async () => {
    const active = {
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool' },
    };
    behave = { ...healthy, tools: probe((p) => [init(p.cwd), active, denied, result('x')]) };
    await expect(call()).resolves.toMatchObject({ content: 'verdict text' });
  });

  test('refuses a non-empty work directory', async () => {
    behave = {
      ...healthy,
      tools: (p) => {
        writeFileSync(join(p.cwd, '..', 'work', 'planted'), 'x');
        return healthy.tools(p);
      },
    };
    await failsWith(call(), 'run_failed');
    expect(steps()).toEqual(['config', 'tools']);
  });

  test('does not send when the budget is spent', async () => {
    let clock = 0;
    behave = {
      ...healthy,
      tools: (p) => {
        clock = 110_000;
        return healthy.tools(p);
      },
    };
    await failsWith(call({ now: () => clock }), 'timeout');
    expect(steps()).toEqual(['config', 'tools']);
  });

  test('caps each step by its own limit and the remaining budget', async () => {
    let clock = 0;
    const spend = (ms: number, reply: (p: Launch) => Reply) => (p: Launch) => {
      clock += ms;
      return reply(p);
    };
    behave = {
      ...healthy,
      config: spend(10_000, healthy.config),
      tools: spend(30_000, healthy.tools),
    };
    await call({ now: () => clock });
    expect(launches.map((l) => l.p.timeoutMs)).toEqual([15_000, 40_000, 70_000]);
  });
});

describe('a run that is not a clean success is a failure', () => {
  test.each<[string, Reply]>([
    ['non-zero exit', { code: 1, stdout: lines(result('x')), stderr: '' }],
    ['status ERROR', { code: 0, stdout: lines(result('x', 'ERROR')), stderr: '' }],
    ['no result event', { code: 0, stdout: 'plain text', stderr: '' }],
    ['a tool ran', { code: 0, stdout: lines(toolStep(1, 'a', false), result('x')), stderr: '' }],
    [
      'a refused tool then ran',
      {
        code: 0,
        stdout: lines(toolStep(1, 'a', true), toolStep(1, 'a', false), result('x')),
        stderr: '',
      },
    ],
  ])('%s', async (_label, reply) => {
    behave = { ...healthy, run: () => reply };
    await failsWith(call(), 'run_failed');
  });

  test.each(['', '  \n'])('rejects an empty response (%j)', async (response) => {
    behave = { ...healthy, run: () => ({ code: 0, stdout: lines(result(response)), stderr: '' }) };
    await failsWith(call(), 'run_failed');
  });

  test('reports a timeout of the runner', async () => {
    behave = {
      ...healthy,
      run: () => {
        throw new Error(`Codex CLI timed out after 5ms ${KEY}`);
      },
    };
    await failsWith(call(), 'timeout');
    expect(JSON.stringify(logged)).not.toContain(KEY);
  });

  test('removes the call directory on failure', async () => {
    behave = { ...healthy, run: () => ({ code: 1, stdout: '', stderr: '' }) };
    await failsWith(call(), 'run_failed');
    expect(existsSync(launches[0]!.p.env.HOME!)).toBe(false);
    expect(existsSync(launches[2]!.p.cwd)).toBe(false);
  });
});

test.skipIf(process.platform !== 'win32')(
  'launches with the allowlisted env on Windows',
  async () => {
    const seen = join(sandbox, 'seen.jsonl');
    const script = join(sandbox, 'fake-agy.js');
    const shim = join(sandbox, 'agy.cmd');
    writeFileSync(
      script,
      `const fs = require('fs'), path = require('path');
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ env: process.env, argv: process.argv.slice(2), stdin }) + '\\n');
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
if (!process.env.GEMINI_API_KEY) { process.stderr.write('GEMINI_API_KEY is not set'); process.exit(1); }
out({ event: 'init', init: { cwd: process.cwd(), permission_mode: 'strict' } });
if (fs.existsSync(path.join(process.cwd(), 'canary.txt'))) {
  out({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', tool_info: { parameters: { Path: 'canary.txt' }, error: { type: 'denied' } } } });
}
out({ event: 'result', result: { status: 'SUCCESS', response: 'from the fake' } });
`,
    );
    writeFileSync(shim, `@"${process.execPath}" "${script}" %*\r\n`);
    const before = process.env.RAPITAS_DATA_DIR;
    // The launcher records ownership under the data dir; keep the real one out.
    process.env.RAPITAS_DATA_DIR = join(sandbox, 'data');
    process.env.RAPITAS_AGY_SENTINEL = 'leak';
    try {
      const res = await callAgyCli(MODEL, [{ role: 'user', content: '日本語' }], undefined, {
        getApiKey: async () => KEY,
        which: () => shim,
        userSettingsPath: () => userSettings,
        makeRoot: () => mkdtemp(join(sandbox, 'call-')),
      });
      expect(res.content).toBe('from the fake');
    } finally {
      delete process.env.RAPITAS_AGY_SENTINEL;
      if (before === undefined) delete process.env.RAPITAS_DATA_DIR;
      else process.env.RAPITAS_DATA_DIR = before;
    }
    const runs = readFileSync(seen, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(runs).toHaveLength(3);
    expect(runs[2].argv).toContain(MODEL);
    expect(runs[2].stdin).toContain('日本語');
    for (const { env } of runs) {
      expect(env.RAPITAS_AGY_SENTINEL).toBeUndefined();
      expect(env.USERPROFILE).toStartWith(sandbox);
    }
  },
  120_000,
);
