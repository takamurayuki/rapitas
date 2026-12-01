'use strict';
/**
 * frontend-watch-sampler.test
 *
 * Pins that the process list comes from one PowerShell kept running: starting
 * one per sample is what Defender and the console set-up made expensive
 * (task 1580).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { createProcessSampler, summarizeTree } = require('./frontend-watch/index.cjs');

const row = (ProcessId, ParentProcessId, mb = 1, seconds = 1) => ({
  ProcessId,
  ParentProcessId,
  WorkingSetSize: mb * 1024 * 1024,
  KernelModeTime: 0,
  UserModeTime: seconds * 1e7,
});
const ROWS = [row(10, 1, 100, 2), row(11, 10, 50, 3), row(12, 11, 25, 5), row(99, 1, 999, 999)];

test('sums the root and its descendants only', () => {
  assert.deepEqual(summarizeTree(ROWS, 10), { pids: [10, 11, 12], rssMb: 175, cpuSeconds: 10 });
});

test('a missing root, an empty list and a parent cycle are handled', () => {
  assert.equal(summarizeTree(ROWS, 12345), null);
  assert.equal(summarizeTree([], 10), null);
  assert.deepEqual(summarizeTree([row(1, 2), row(2, 1)], 1).pids, [1, 2]);
});

/** A stand-in child: `reply` decides what each request line gets back. */
const fakeSpawn = (reply) => {
  const children = [];
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    child.stdin.on('data', () => reply(child, children.indexOf(child)));
    children.push(child);
    return child;
  };
  return { children, spawnFn };
};
const answer = (child) => {
  const text = `${JSON.stringify(ROWS)}\r\n`;
  // Split to show that a reply arriving in pieces is still one line.
  child.stdout.write(text.slice(0, 20));
  child.stdout.write(text.slice(20));
};
const make = (reply, opts = {}) => {
  const fake = fakeSpawn(reply);
  const warnings = [];
  const sampler = createProcessSampler({
    spawn: fake.spawnFn,
    log: { warn: (m) => warnings.push(m) },
    ...opts,
  });
  return { ...fake, warnings, sampler };
};

test('starts one process for many samples', async () => {
  const s = make(answer);
  for (let i = 0; i < 5; i += 1) assert.equal((await s.sampler.sample(10)).cpuSeconds, 10);
  assert.equal(s.children.length, 1);
  s.sampler.stop();
});

for (const [what, break_] of [
  ['does not answer in time', () => {}],
  ['answers ERR', (c) => c.stdout.write('ERR\r\n')],
  ['answers garbage', (c) => c.stdout.write('{nope\r\n')],
  ['exits', (c) => c.emit('exit', 1)],
  ['cannot be started', (c) => c.emit('error', new Error('ENOENT'))],
  ['has a broken stdin', (c) => c.stdin.emit('error', new Error('EPIPE'))],
]) {
  test(`returns null and starts afresh when the child ${what}`, async () => {
    const s = make((child, index) => (index === 0 ? break_(child) : answer(child)), {
      timeoutMs: 20,
    });
    assert.equal(await s.sampler.sample(10), null);
    assert.equal((await s.sampler.sample(10)).cpuSeconds, 10);
    assert.equal(s.children.length, 2);
    s.sampler.stop();
  });
}

test('a late reply from a replaced child is ignored', async () => {
  const s = make((child, index) => index === 1 && child.emit('noop'), { timeoutMs: 20 });
  await s.sampler.sample(10);
  const second = s.sampler.sample(10);
  s.children[0].stdout.write(`${JSON.stringify(ROWS)}\n`);
  assert.equal(await second, null);
  s.sampler.stop();
});

test('warns once per run of failures', async () => {
  let ok = false;
  const s = make((child) => (ok ? answer(child) : child.stdout.write('ERR\n')));
  await s.sampler.sample(10);
  await s.sampler.sample(10);
  assert.equal(s.warnings.length, 1);
  ok = true;
  await s.sampler.sample(10);
  ok = false;
  await s.sampler.sample(10);
  assert.equal(s.warnings.length, 2);
  s.sampler.stop();
});

test('a spawn that throws is a failed sample', async () => {
  const sampler = createProcessSampler({
    spawn: () => {
      throw new Error('EACCES');
    },
    log: { warn: () => {} },
  });
  assert.equal(await sampler.sample(10), null);
});

test('a second request while one is outstanding is refused', async () => {
  const s = make(() => {}, { timeoutMs: 20 });
  const first = s.sampler.sample(10);
  assert.equal(await s.sampler.sample(10), null);
  assert.equal(s.children.length, 1);
  await first;
  s.sampler.stop();
});

test('stop() kills the child, settles the pending sample and starts nothing more', async () => {
  const s = make(() => {});
  const pending = s.sampler.sample(10);
  s.sampler.stop();
  s.sampler.stop();
  assert.equal(await pending, null);
  assert.equal(s.children[0].killed, true);
  assert.equal(await s.sampler.sample(10), null);
  assert.equal(s.children.length, 1);
  assert.equal(s.warnings.length, 0);
});

test(
  'a real PowerShell answers twice from one process',
  { skip: process.platform !== 'win32' && 'Windows only' },
  async () => {
    let starts = 0;
    let child;
    const sampler = createProcessSampler({
      spawn: (...args) => {
        starts += 1;
        child = spawn(...args);
        return child;
      },
      log: { warn: (m) => console.warn(m) },
    });
    try {
      const first = await sampler.sample(process.pid);
      const second = await sampler.sample(process.pid);
      assert.ok(first && first.pids.includes(process.pid));
      assert.ok(second && second.cpuSeconds >= 0 && second.rssMb > 0);
      assert.equal(starts, 1);
      // A killed dev.js only closes the pipe: the child must leave by itself.
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      assert.equal(await exited, 0);
    } finally {
      sampler.stop();
    }
  },
);
