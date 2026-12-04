/** 実際の CLI 分岐を、ファイル・HTTP・停止操作を隔離して検証する。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const owner = require('./dev-owner.cjs');
const vk = require('../../scripts/process-kill/verified-kill.cjs');
const { createPidFiles } = require('./dev-stack/pid-files.cjs');
const DEV = path.join(__dirname, 'dev.js');
const DATA = path.resolve(__dirname, '..', '.data');
const names = ['dev.pid', 'frontend.pid', 'backend.pid'];
const roots = { 'dev.pid': 100, 'frontend.pid': 300, 'backend.pid': 200 };
const row = (pid, ppid = 0, exe = 'node.exe') => ({ pid, ppid, exe, birth: String(pid), cmd: '' });
const ioError = (code) => Object.assign(new Error(code), { code });
const noop = () => {};
const stopBackend = (remove) => { remove(200); remove(201); };
function runCli(t, header, code, setup) {
  const state = {
    files: Object.fromEntries(names.map((name) => [name, JSON.stringify(row(roots[name]))])),
    rows: [row(100), row(200, 100), row(201, 200), row(202, 201), row(300, 100), row(301, 300), row(302, 301)],
    ports: new Map([[3001, 201], [3000, 301]]),
    calls: [], reads: [], logs: [], clock: 0, tableReads: 0,
  };
  Object.assign(state.rows[2], { exe: 'bun.exe', cmd: 'bun rapitas-backend/server-main.ts' });
  setup(state);
  const { calls, logs } = state, log = (message) => logs.push(message);
  const remove = (pid) => {
    state.rows = state.rows.filter((r) => r.pid !== pid);
    for (const [port, listener] of state.ports) if (listener === pid) state.ports.delete(port);
  };
  const fakeFs = {
    existsSync: () => true,
    mkdirSync: noop,
    writeFileSync: noop,
    readFileSync(file) {
      const name = path.basename(file);
      assert.ok(names.includes(name) && file === path.join(DATA, name), file);
      state.reads.push(name);
      const saved = state.files[name];
      const value = Array.isArray(saved) ? saved.shift() : saved;
      if (value instanceof Error) throw value;
      if (value === undefined) throw ioError('ENOENT');
      return value;
    },
    unlinkSync: () => block(),
  };
  let exitCode, result;
  const events = {}, block = () => { escaped = true; throw new Error('隔離外の接続またはプロセス操作'); };
  let escaped = false;
  const runner = {
    argv: ['node', DEV, '--stop'], env: {}, pid: 999, platform: 'win32', execPath: process.execPath,
    cwd: () => __dirname, kill: block,
    on: (name, fn) => { events[name] = fn; },
    exit: (code) => { exitCode = code; events.exit?.(code); },
  };
  t.mock.method(require('node:net').Socket.prototype, 'connect', block);
  const fakeChild = {
    execFileSync(command) {
      if (command !== 'netstat.exe') return block();
      calls.push('netstat');
      const value = state.portError?.();
      if (value instanceof Error) throw value;
      if (value !== undefined) return value;
      return [...header,
        ...[...state.ports].map(([port, pid]) => 'TCP 127.0.0.1:' + port + ' 0.0.0.0:0 LISTENING ' + pid),
        ...(state.extraLines || []),
      ].join('\n');
    },
    spawnSync(command, args) {
      if (command !== runner.execPath || args[0] !== '-e' || !args[1].includes('/agents/shutdown')) return block();
      calls.push('post');
      state.onPost?.(remove);
      return { status: 0, stdout: String(state.httpStatus ?? 200) };
    },
  };
  const readTableSync = () => {
    if (++state.tableReads === state.tableFailure) throw new Error('一覧を取得できない');
    return { rows: state.rows };
  };
  const fakeOwner = {
    ...owner,
    withKillBudget: (ms, fn) => owner.withKillBudget(ms, fn, () => state.clock),
    killPidFileProcessDetailed(info, opts) {
      return owner.killPidFileProcessDetailed(info, { ...opts, deps: {
        now: () => state.clock,
        readTableSync: () => ({ rows: state.rows, portOwners: [state.ports.get(3001)].filter(Boolean) }),
        audit: noop,
        executeSync(targets) {
          return targets.filter(({ pid }) => pid !== state.missing).map(({ pid }) => {
            calls.push('kill ' + pid);
            if (state.expire === pid) state.clock = 30_000;
            if (state.denied === pid) return { pid, result: 'refused', why: 'access-denied' };
            if (state.timeout === pid) return { pid, result: 'refused', why: 'kill-timeout' };
            if (state.remain !== pid) remove(pid);
            return { pid, result: 'killed' };
          });
        },
      } });
    },
  };
  const factory = new Proxy({}, { get: (exports, key) => exports[key] ?? (() => ({})) });
  function load(file) {
    const mod = { exports: {} };
    const resolve = createRequire(file).resolve;
    const fakeRequire = (id) => {
      if (['fs', 'node:fs'].includes(id)) return fakeFs;
      if (['path', 'node:path'].includes(id)) return path;
      if (['child_process', 'node:child_process'].includes(id)) {
        return new Proxy(fakeChild, { get: (child, key) => child[key] ?? block });
      }
      if (/^(?:node:)?(?:https?|net|tls)$/.test(id)) return { request: block, get: block, connect: block };
      if (id.endsWith('/verified-kill.cjs')) return { ...vk, readTableSync };
      if (id.endsWith('/dev-owner.cjs')) return fakeOwner;
      if (id === './dev-session-log.cjs') return {
        createDevSessionLog: () => ({ wrapConsole: noop, appendDevEvent: noop, startHeartbeat: noop }),
      };
      if (id === './dev-stack/lifecycle/index.cjs') return {
        createFileWatcher: () => ({}),
        createShutdown: ({ state: stack }) => ({ cleanupSync: () => {
          if (!stack.isCleaningUp) calls.push('legacy cleanup');
        } }),
      };
      if (id === './dev-stack/index.cjs') return Object.assign(factory, load(resolve('./dev-stack/pid-files.cjs')));
      if (id === './dev-stop.cjs') {
        const stop = load(resolve(id));
        return { ...stop, stopFromCli: (opts) => (result = stop.stopFromCli(opts)) };
      }
      if (id.startsWith('./')) return factory;
      return block();
    };
    const FakeDate = class extends Date { static now() { return state.clock; } };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      __dirname: path.dirname(file), require: fakeRequire, module: mod, process: runner,
      console: { log, warn: log, error: log }, Date: FakeDate,
      Atomics: { wait: (_a, _b, _c, ms) => { state.clock += ms; } },
      fetch: block,
    }, { filename: file });
    return mod.exports;
  }
  load(DEV);
  assert.equal(escaped, false, '3000・3001 を含む実接続や実プロセス操作は遮断する');
  assert.equal(exitCode, code, logs.join('\n'));
  assert.equal(result.ok, code === 0);
  assert.ok(!calls.includes('legacy cleanup'));
  for (const step of ['stop frontend.pid', 'stop backend.pid', 'sweep-strays', 'confirm-port 3000', 'confirm-port 3001']) {
    assert.ok(logs.some((line) => line.includes(step)), logs.join('\n'));
  }
  for (const pid of [900, 999]) assert.ok(!calls.includes('kill ' + pid));
  return { ...state, result };
}
for (const header of [
  ['Active Connections', 'Proto Local Address Foreign Address State PID'],
  ['アクティブな接続', '  プロトコル  ローカル アドレス  外部アドレス  状態  PID'],
  ['文字コード変換後の接続一覧', '  �v���g�R��  ���[�J��  �O��  ���  PID'],
]) {
  for (const [name, file, value, code] of [
    ['ENOENT', 'dev.pid', undefined, 0],
    ['EACCES', 'dev.pid', ioError('EACCES'), 1],
    ['EPERM', 'dev.pid', ioError('EPERM'), 1],
    ['EIO', 'backend.pid', ioError('EIO'), 1],
    ['壊れた JSON', 'frontend.pid', '{', 1],
    ['null', 'frontend.pid', 'null', 1],
    ['配列', 'frontend.pid', '[]', 1],
    ['無効な PID', 'frontend.pid', '{"pid":0}', 1],
    ['旧形式', 'dev.pid', '{"pid":123}', 1],
    ['再読 EIO', 'dev.pid', [JSON.stringify(row(100)), ioError('EIO')], 1],
    ['再読時に差し替え', 'dev.pid', [JSON.stringify(row(100)), JSON.stringify(row(900))], 1],
  ]) {
    test(header[0] + ': 本番 CLI の PID 読み取り ' + name, (t) => {
      const r = runCli(t, header, code, (s) => {
        s.files = { [file]: Array.isArray(value) ? value.slice() : value };
        s.rows = file === 'dev.pid' && Array.isArray(value) ? [row(100)] : [];
        s.ports.clear();
      });
      assert.ok(names.every((name) => r.reads.includes(name)));
      assert.equal(r.reads.filter((n) => n === file).length, value === undefined || Array.isArray(value) ||
        name === '旧形式' ? 2 : 1);
    });
  }
  for (const [name, setup, code, reason] of [
    ['全対象の終了', (s) => { s.onPost = stopBackend; }, 0],
    ['PID 再利用', (s) => { s.rows[0].birth = '999'; s.rows[1].ppid = 0; s.rows[4].ppid = 0; }, 0, 'protected'],
    ['親が先に消えて子孫だけ残る', (s) => { s.onPost = stopBackend; s.remain = 202; }, 1, 'pid=202'],
    ['停止拒否', (s) => { s.denied = 302; }, 1, 'access-denied'],
    ['停止の時間切れ', (s) => { s.timeout = 302; }, 1, 'kill-timeout'],
    ['全体の時間切れ', (s) => { s.expire = 100; }, 1, 'budget-exceeded'],
    ['事前の一覧取得失敗', (s) => { s.tableFailure = 1; }, 1, '一覧を取得できない'],
    ['残存掃除の一覧取得失敗', (s) => { s.tableFailure = 3; }, 1, '一覧を取得できない'],
    ['最終一覧の取得失敗', (s) => { s.tableFailure = 4; }, 1, '一覧を取得できない'],
    ['子孫の身元不明', (s) => { s.rows.at(-1).birth = ''; }, 1, 'pid=302'],
    ['子孫結果なし', (s) => { s.missing = 302; }, 1, 'not-executed'],
    ['自己 PID', (s) => { s.files['dev.pid'] = JSON.stringify(row(999)); }, 1, 'self'],
    ['空きポートでも postcss が残る', (s) => { s.remain = 302; }, 1, 'pid=302'],
    ['知らない所有者が再占有', (s) => { s.onPost = () => s.ports.set(3000, 900); }, 1, 'busy'],
    ['身元未確認のバックエンド候補', (s) => { s.ports.set(3001, 900); }, 1, '身元未確認'],
    ['HTTP 401 の後に身元確認して停止', (s) => { s.httpStatus = 401; }, 0, 'rejected'],
    ['ポートの照会障害', (s) => { s.portError = () => new Error('照会失敗'); }, 1, '照会失敗'],
    ['片側だけの最終ポート照会障害', (s) => {
      s.onPost = (remove) => remove(201);
      let calls = 0;
      s.portError = () => (++calls === 3 ? new Error('片側の照会失敗') : undefined);
    }, 1, 'confirm-port 3000: free'],
    ['壊れたポート一覧', (s) => { s.portError = () => 'unparseable output'; }, 1, 'netstat'],
    ['空のポート一覧出力', (s) => { s.portError = () => ''; }, 1, 'netstat'],
    ['途中で切れたデータ行', (s) => { s.extraLines = ['TCP 127.0.0.1:3000']; }, 1, 'netstat'],
    ['別ポートの IPv6 と UDP', (s) => { s.extraLines = ['TCP [::]:8080 [::]:0 LISTENING 900', 'UDP [::]:5353 *:* 900']; }, 0],
    ...['UDP 0.0.0.0:55897 192.0.2.1:443 900', 'UDP 127.0.0.1:49664 127.0.0.1:49664 900', 'UDP [fe80::1%12]:55897 [fe80::2%12]:443 900'].map((line) => [
      '全対象の終了・接続済み ' + line, (s) => { s.onPost = stopBackend; s.extraLines = [line]; }, 0,
    ]),
    ['途中で切れた UDP 行', (s) => { s.extraLines = ['UDP 127.0.0.1:49664 127.0.0.1:49664']; }, 1, 'netstat'],
    ['余分な列の UDP 行', (s) => { s.extraLines = ['UDP 0.0.0.0:55897 192.0.2.1:443 LISTENING 900']; }, 1, 'netstat'],
  ]) {
    test(header[0] + ': 停止結果のケース表 ' + name, (t) => {
      const r = runCli(t, header, code, setup);
      if (reason) assert.ok(r.logs.join('\n').includes(reason), r.logs.join('\n'));
      if (name.startsWith('全対象の終了')) {
        assert.deepEqual(r.rows, []);
        assert.equal(r.ports.size, 0);
        assert.equal(r.calls.filter((call) => call === 'post').length, 1);
        assert.ok(r.calls.indexOf('kill 100') < r.calls.indexOf('post'));
        assert.ok(r.calls.indexOf('kill 300') < r.calls.indexOf('kill 202'));
      }
      if (name === 'PID 再利用') assert.deepEqual(r.rows.map(({ pid }) => pid), [100]);
      if (name === '全体の時間切れ') assert.deepEqual(r.calls.filter((c) => c.startsWith('kill')), ['kill 100']);
      if (name === '身元未確認のバックエンド候補') assert.ok(!r.calls.includes('post'));
      if (name === '空きポートでも postcss が残る') {
        assert.deepEqual(Array.from(r.result.busyPorts), []);
        assert.ok(r.result.steps.some((s) => s.targets?.some((target) => target.pid === 302 && target.why === 'still-running')));
      }
    });
  }
}
for (const [scenario, deletes, warning, replacement] of [
  ['同一記録', 1], ['読取直後', 1], ['削除直前', 1], ['二重終了', 1],
  ['別 PID', 0, null, { pid: 1 }], ['別起動時刻', 0, null, { startedAt: 'later' }],
  ['別 birth', 0, null, { birth: '0' }], ['旧形式', 0, null, { startedAt: undefined }], ['未起動', 0], ['不在', 0],
  ['EIO', 0, 'EIO'], ['EACCES', 0, 'EACCES'], ['破損', 0, '解析失敗'], ['削除失敗', 1, 'EPERM'],
  ['ロック残留', 0, 'EEXIST'], ['書込失敗', 0], ['身元取得失敗', 1],
]) {
  test('通常終了の起動元記録: ' + scenario, (t) => {
    const pidFile = path.join(DATA, 'dev.pid'), lock = pidFile + '.lock';
    const warnings = [];
    let saved, locked = false, unlinks = 0, interrupt = scenario;
    t.mock.method(vk, 'readIdentitySync', () => scenario === '身元取得失敗' ? null : row(process.pid));
    const checkLock = (file, expected = pidFile) => assert.ok(locked && file === expected, file);
    const compete = (timing) => { if (interrupt === timing) assert.throws(() => next.writeOwnerFile(), /EEXIST/); };
    const fs = {
      mkdirSync(file) {
        if (file === DATA) return;
        assert.equal(file, lock);
        if (locked) throw ioError('EEXIST');
        locked = true;
      },
      rmdirSync(file) { checkLock(file, lock); locked = false; },
      readFileSync(file) {
        checkLock(file);
        if (warning === scenario || saved === undefined) throw ioError(warning === scenario ? scenario : 'ENOENT');
        compete('読取直後');
        return saved;
      },
      writeFileSync(file, body) {
        checkLock(file);
        if (scenario === '書込失敗') throw ioError('EIO');
        saved = body;
      },
      unlinkSync(file) {
        checkLock(file);
        unlinks++;
        compete('削除直前');
        if (scenario === '削除失敗') throw ioError('EPERM');
        saved = undefined;
      },
    };
    const deps = { dataDir: DATA, log: { warn: (msg) => warnings.push(msg) }, fs };
    const files = createPidFiles(deps), next = createPidFiles(deps);
    if (scenario === '書込失敗') assert.throws(() => files.writeOwnerFile(), /EIO/);
    else if (scenario !== '未起動') files.writeOwnerFile();
    if (replacement) saved = JSON.stringify({ ...JSON.parse(saved), ...replacement });
    if (['不在', '破損', '未起動'].includes(scenario)) saved = scenario === '不在' ? undefined : '{';
    if (scenario === 'ロック残留') {
      locked = true;
      assert.throws(() => next.writeOwnerFile(), /EEXIST/);
    }
    const before = saved;
    files.removeOwnerFileIfMine();
    assert.equal(unlinks, deletes);
    assert.equal(saved, deletes && scenario !== '削除失敗' ? undefined : before);
    if (warning) assert.ok(warnings.some((msg) => msg.includes(warning)), warnings.join('\n'));
    assert.equal(locked, scenario === 'ロック残留');
    if (!['読取直後', '削除直前', '二重終了'].includes(scenario)) return;
    interrupt = undefined;
    next.writeOwnerFile();
    const latest = saved;
    files.removeOwnerFileIfMine();
    assert.deepEqual([saved, unlinks], [latest, deletes]);
  });
}
