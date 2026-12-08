/**
 * persistent-reader.test
 *
 * Task 1682: async process-table reads go through one long-lived PowerShell
 * reader instead of one powershell.exe per call. Uses a fake spawn / execFile
 * (bindChildProcess), so it runs on every OS without starting PowerShell.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const reader = require('./persistent-reader.cjs');
const { readTable } = require('./read.cjs');
const { bindChildProcess } = require('./child-process.cjs');

const tableBody = (pid, extra = {}) =>
  JSON.stringify({
    rows: [{ pid, ppid: 1, birth: '6390', exe: 'x.exe', cmd: 'x' }],
    portOwners: [],
    portOwnersKnown: true,
    ...extra,
  });

let fx;

// Most cases test one mechanism at a time: no startup grace, no coalescing wait.
const ISOLATED = { startupGraceMs: 0, coalesceMs: 0 };

/** Fake child_process whose reader children answer through `fx.behave`. */
function setup(opts = {}, base = ISOLATED) {
  fx = {
    spawns: [],
    execFiles: [],
    behave: (req, child) => child.reply({ id: req.id, ok: true, body: tableBody(child.value) }),
    legacy: (cb) => setImmediate(() => cb(null, tableBody(111), '')),
  };
  bindChildProcess({
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 2_000_000_000 + fx.spawns.length;
      child.value = 200 + fx.spawns.length;
      child.writes = [];
      child.kills = 0;
      child.ends = 0;
      child.ref = () => {};
      child.unref = () => {};
      child.kill = () => {
        child.kills += 1;
      };
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stdout.unref = () => {};
      child.stdout.ref = () => {};
      child.stdin = new EventEmitter();
      child.stdin.unref = () => {};
      child.stdin.ref = () => {};
      child.stdin.end = () => {
        child.ends += 1;
      };
      child.stdin.write = (text) => {
        for (const line of String(text).split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          child.writes.push(msg);
          if ('id' in msg) setImmediate(() => fx.behave(msg, child));
        }
        return true;
      };
      // Split every answer in two chunks: the reader must join partial lines.
      child.reply = (obj) => {
        const text = JSON.stringify(obj) + '\n';
        const cut = Math.floor(text.length / 2);
        child.stdout.emit('data', text.slice(0, cut));
        child.stdout.emit('data', text.slice(cut));
      };
      fx.spawns.push(child);
      return child;
    },
    execFile: (file, args, o, cb) => {
      fx.execFiles.push({ file, args });
      if (file === 'ps' || file === 'lsof') setImmediate(() => cb(null, '', ''));
      else fx.legacy(cb);
      return { pid: 7000 + fx.execFiles.length };
    },
  });
  reader.resetPersistentReader();
  reader.setPersistentReaderEnabled(true);
  reader.configurePersistentReader({ ...base, ...opts });
}

test.afterEach(() => {
  reader.resetPersistentReader();
  bindChildProcess(null);
});

const legacyReads = () => fx.execFiles.filter((c) => c.file !== 'lsof').length;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('(a) 10 PID reads and 10 full reads with the port start one reader and no powershell', async () => {
  setup();
  for (let i = 0; i < 10; i++) {
    const t = await readTable({ pids: [process.pid], timeoutMs: 5000 });
    assert.equal(t.rows[0].pid, 200);
  }
  for (let i = 0; i < 10; i++) {
    const t = await readTable({ withPort: true, timeoutMs: 15000 });
    assert.equal(t.portOwnersKnown, true);
  }
  assert.equal(fx.spawns.length, 1);
  assert.equal(fx.execFiles.length, 0);
});

test('(b) disabled (the old path) starts one process per call', async () => {
  setup();
  reader.setPersistentReaderEnabled(false);
  for (let i = 0; i < 10; i++) await readTable({ pids: [process.pid], timeoutMs: 5000 });
  for (let i = 0; i < 10; i++) await readTable({ withPort: true, timeoutMs: 15000 });
  assert.equal(legacyReads(), 20);
  assert.equal(fx.spawns.length, 0);
});

test('(c) a reader that dies mid-request falls back once and is restarted', async () => {
  setup();
  fx.behave = (req, child) => child.emit('exit', 1, null);
  const t = await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(t.rows[0].pid, 111);
  assert.equal(legacyReads(), 1);
  fx.behave = (req, child) => child.reply({ id: req.id, ok: true, body: tableBody(child.value) });
  const again = await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns.length, 2);
  assert.equal(again.rows[0].pid, 201);
  assert.equal(legacyReads(), 1);
});

test('(d) a silent reader times out: fallback once, kill, and its late answer is never used', async () => {
  setup({ maxReaderWaitMs: 50, timeoutsToKill: 1, holdMs: 0 });
  fx.behave = () => {};
  const t = await readTable({ pids: [5], timeoutMs: 2000 });
  assert.equal(t.rows[0].pid, 111);
  assert.equal(legacyReads(), 1);
  const old = fx.spawns[0];
  assert.equal(old.kills, 1);
  fx.behave = (req, child) => {
    // The old child answers the NEW request's id first, with its own value.
    old.reply({ id: req.id, ok: true, body: tableBody(999) });
    old.emit('exit', 1, null);
    setTimeout(() => child.reply({ id: req.id, ok: true, body: tableBody(child.value) }), 10);
  };
  const next = await readTable({ pids: [5], timeoutMs: 2000 });
  assert.equal(next.rows[0].pid, 201);
  assert.equal(fx.spawns.length, 2);
  assert.equal(legacyReads(), 1);
});

test('(e) an answer with another id is dropped and the matching one is used', async () => {
  setup();
  fx.behave = (req, child) => {
    child.reply({ id: req.id + 100, ok: true, body: tableBody(999) });
    child.reply({ id: req.id, ok: true, body: tableBody(child.value) });
  };
  const t = await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(t.rows[0].pid, 200);
  assert.equal(reader.getReaderStats().staleDropped, 1);
});

test('(f) an unparseable line discards the reader; ok:false only falls back', async () => {
  setup();
  fx.behave = (req, child) => child.stdout.emit('data', '{"id":' + req.id + ',"ok":tr\n');
  assert.equal((await readTable({ pids: [5], timeoutMs: 5000 })).rows[0].pid, 111);
  assert.equal(legacyReads(), 1);
  assert.equal(fx.spawns[0].ends, 1);

  fx.behave = (req, child) => child.reply({ id: req.id, ok: false, error: 'boom' });
  assert.equal((await readTable({ pids: [5], timeoutMs: 5000 })).rows[0].pid, 111);
  assert.equal(fx.spawns.length, 2);
  assert.equal(legacyReads(), 2);
  fx.behave = (req, child) => child.reply({ id: req.id, ok: true, body: tableBody(child.value) });
  assert.equal((await readTable({ pids: [5], timeoutMs: 5000 })).rows[0].pid, 201);
  assert.equal(fx.spawns.length, 2);
});

test('(g) when the fallback fails too, the read rejects', async () => {
  setup();
  fx.behave = (req, child) => child.emit('exit', 1, null);
  fx.legacy = (cb) => setImmediate(() => cb(new Error('legacy failed'), '', ''));
  await assert.rejects(readTable({ pids: [5], timeoutMs: 5000 }), /legacy failed/);
});

test('(h) three startup failures in a row hold spawning for 60 s', async () => {
  let now = 1_000_000;
  setup({ now: () => now });
  fx.behave = (req, child) => child.emit('exit', 1, null);
  for (let i = 0; i < 3; i++) await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns.length, 3);
  await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns.length, 3);
  assert.equal(legacyReads(), 4);
  now += 60_001;
  fx.behave = (req, child) => child.reply({ id: req.id, ok: true, body: tableBody(child.value) });
  assert.equal((await readTable({ pids: [5], timeoutMs: 5000 })).rows[0].pid, 203);
  assert.equal(fx.spawns.length, 4);
});

// NOTE: On 2026-12-07 a loaded PC made every read pass 8 s; killing the reader
// on each timeout respawned powershell.exe ~7 times a minute plus a one-shot per
// read. A slow reader is kept; only `timeoutsToKill` timeouts in a row kill it.
const SLOW_CASES = [
  // [name, answers in time per request, expected kills, expected spawns]
  ['one late answer keeps the reader', [false, true], 0, 1],
  ['two late answers in a row keep the reader', [false, false, true], 0, 1],
  ['an answer in time resets the count', [false, false, true, false, false, true], 0, 1],
  ['three late answers in a row kill once and respawn', [false, false, false, true], 1, 2],
];
for (const [name, inTime, kills, spawns] of SLOW_CASES) {
  test(`(slow) ${name}`, async () => {
    setup({ maxReaderWaitMs: 30, holdMs: 0 });
    let n = 0;
    fx.behave = (req, child) => {
      const late = !inTime[n++];
      setTimeout(
        () => child.reply({ id: req.id, ok: true, body: tableBody(child.value) }),
        late ? 80 : 0,
      );
    };
    for (let i = 0; i < inTime.length; i++) {
      const t = await readTable({ pids: [5], timeoutMs: 2000 });
      // A late answer is never used: the read takes the one-shot fallback (111).
      assert.equal(t.rows[0].pid, inTime[i] ? 200 + fx.spawns.length - 1 : 111, `read ${i}`);
      await tick(100); // let the late answer arrive before the next read
    }
    assert.equal(
      fx.spawns.reduce((s, c) => s + c.kills, 0),
      kills,
    );
    assert.equal(fx.spawns.length, spawns);
    assert.equal(legacyReads(), inTime.filter((x) => !x).length);
  });
}

// Task 1840: production startupGraceMs (30 s) and holdMs (60 s); only the clock
// is injected, so these rows also pin the two defaults.
let clock;
const read = () => readTable({ pids: [5], timeoutMs: 2000 });
const kills = () => fx.spawns.reduce((sum, child) => sum + child.kills, 0);
const answer = (req, child) => child.reply({ id: req.id, ok: true, body: tableBody(child.value) });

function holdSetup() {
  clock = 1_000_000;
  setup({ maxReaderWaitMs: 30, now: () => clock }, { coalesceMs: 0 });
  fx.behave = () => {};
}

/** Let `count` reads time out when the reader (started by the first) is `ageMs` old. */
async function timeOut(count, ageMs) {
  for (let i = 0; i < count; i++) {
    const pending = read();
    if (i === 0) clock += ageMs;
    assert.equal((await pending).rows[0].pid, 111);
  }
}

const HOLD_CASES = [
  // [name, reader age at the timeouts, timeouts, kills, probes: [ms after, answered by, spawns]]
  ['a cold reader is kept during startup', 0, 5, 0, [[0, 200, 1]]],
  ['still cold 1ms before startupGraceMs', 29_999, 3, 0, [[0, 200, 1]]],
  ['grace ends at exactly startupGraceMs', 30_000, 3, 1, [[0, 111, 1]]],
  ['two timeouts after the grace keep the reader', 60_000, 2, 0, [[0, 200, 1]]],
  ['three timeouts hold the respawn', 60_000, 3, 1, [[0, 111, 1]]],
  ['still held 1ms before the end', 60_000, 3, 1, [[59_999, 111, 1]]],
  [
    'respawns after the hold',
    60_000,
    3,
    1,
    [
      [59_999, 111, 1],
      [1, 201, 2],
    ],
  ],
];
for (const [name, ageMs, timeouts, expectedKills, probes] of HOLD_CASES) {
  test(`(hold) ${name}`, async () => {
    holdSetup();
    await timeOut(timeouts, ageMs);
    assert.equal(kills(), expectedKills);
    assert.equal(reader.getReaderStats().timeouts, timeouts);
    assert.equal(reader.getReaderStats().timeoutKills, expectedKills);
    fx.behave = answer;
    for (const [later, answeredBy, spawns] of probes) {
      clock += later;
      assert.equal((await read()).rows[0].pid, answeredBy);
      assert.equal(fx.spawns.length, spawns);
    }
  });
}

// An answer, even a late or a failed one, proves the reader finished starting.
const WARMING_ANSWERS = [
  ['a late answer ends the grace', (req, child) => setTimeout(() => answer(req, child), 60)],
  ['an ok:false answer ends the grace', (req, child) => child.reply({ id: req.id, ok: false })],
];
for (const [name, first] of WARMING_ANSWERS) {
  test(`(hold) ${name}`, async () => {
    holdSetup();
    fx.behave = first;
    await timeOut(1, 0);
    await tick(80);
    fx.behave = () => {};
    await timeOut(2, 0);
    assert.equal(kills(), 0);
    await timeOut(1, 0);
    assert.equal(kills(), 1);
    assert.equal(fx.spawns.length, 1);
  });
}

test('(hold) the reader started after a hold gets its own startup grace', async () => {
  holdSetup();
  await timeOut(3, 60_000);
  clock += 60_000;
  await timeOut(5, 0);
  assert.equal(fx.spawns.length, 2);
  assert.equal(kills(), 1);
});

test('(i) two concurrent reads share one reader and both get answers', async () => {
  setup();
  const [a, b] = await Promise.all([
    readTable({ pids: [5], timeoutMs: 5000 }),
    readTable({ withPort: true, timeoutMs: 5000 }),
  ]);
  assert.equal(a.rows[0].pid, 200);
  assert.equal(b.rows[0].pid, 200);
  assert.equal(fx.spawns.length, 1);
  assert.equal(fx.execFiles.length, 0);
  const ids = fx.spawns[0].writes.filter((w) => 'id' in w).map((w) => w.id);
  assert.equal(new Set(ids).size, 2);
});

test('(j) a request that times out while queued falls back without killing the reader', async () => {
  setup();
  let release;
  fx.behave = (req, child) => {
    release = () => child.reply({ id: req.id, ok: true, body: tableBody(child.value) });
  };
  const first = readTable({ withPort: true, timeoutMs: 10_000 });
  const queued = await readTable({ pids: [5], timeoutMs: 100 });
  assert.equal(queued.rows[0].pid, 111);
  assert.equal(legacyReads(), 1);
  assert.equal(fx.spawns[0].kills, 0);
  assert.equal(reader.getReaderStats().timeouts, 1);
  while (!release) await tick();
  release();
  assert.equal((await first).rows[0].pid, 200);
  assert.equal(fx.spawns.length, 1);
  // The queued request was never sent.
  assert.equal(fx.spawns[0].writes.filter((w) => 'id' in w).length, 1);
});

test('(k) the first line names the owner and requests carry only allow-listed keys', async () => {
  setup();
  await readTable({ pids: [5, 6], withPort: true, timeoutMs: 5000 });
  const [owner, req] = fx.spawns[0].writes;
  assert.deepEqual(owner, { owner: process.pid });
  assert.deepEqual(Object.keys(req).sort(), ['id', 'kind', 'pids', 'port', 'withPort']);
  assert.deepEqual(req.pids, [5, 6]);
  assert.equal(req.kind, 'table');
  assert.equal(req.port, 3001);
  assert.equal(req.withPort, true);
});

test('(l) portOwnersKnown:false from the reader stays false', async () => {
  setup();
  fx.behave = (req, child) =>
    child.reply({ id: req.id, ok: true, body: tableBody(1, { portOwnersKnown: false }) });
  const t = await readTable({ withPort: true, timeoutMs: 5000 });
  assert.equal(t.portOwnersKnown, false);
  assert.deepEqual(t.portOwners, []);
});

test('(m) shutdown closes stdin; the next read starts a new reader', async () => {
  setup();
  await readTable({ pids: [5], timeoutMs: 5000 });
  reader.shutdownPersistentReader();
  assert.equal(fx.spawns[0].ends, 1);
  assert.equal(fx.spawns[0].kills, 0);
  await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns.length, 2);
});

test('recycling after N answers closes the idle reader with EOF and starts a fresh one', async () => {
  setup({ recycleAfter: 1 });
  await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns[0].ends, 1);
  await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns.length, 2);
  assert.equal(fx.execFiles.length, 0);
});

test('a PID list that is not all integers bypasses the reader (no full-table read)', async () => {
  setup();
  await readTable({ pids: [Number.NaN], timeoutMs: 5000 }).catch(() => {});
  assert.equal(fx.spawns.length, 0);
  assert.equal(legacyReads(), 1);
});

test('defaults: off unless enabled by the backend, and never under NODE_ENV=test', () => {
  reader.resetPersistentReader();
  assert.equal(reader.isPersistentReaderEnabled(), false);
  const env = process.env.NODE_ENV;
  try {
    reader.enableByDefault();
    process.env.NODE_ENV = 'test';
    assert.equal(reader.isPersistentReaderEnabled(), false);
    process.env.NODE_ENV = 'production';
    assert.equal(reader.isPersistentReaderEnabled(), process.platform === 'win32');
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
});
