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
function runCli(t, setup, header) {
  const state = {
    files: Object.fromEntries(names.map((name) => [name, JSON.stringify(row(roots[name]))])),
    rows: [row(100), row(200, 100), row(201, 200), row(202, 201), row(300, 100), row(301, 300), row(302, 301)],
    ports: new Map([[3001, 201], [3000, 301]]),
    calls: [],
    reads: [],
    logs: [],
    clock: 0,
    tableReads: 0,
    posts: 0,
  };
  Object.assign(state.rows[2], { exe: 'bun.exe', cmd: 'bun rapitas-backend/server-main.ts' });
  setup?.(state);
  const { calls, reads, logs } = state;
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
      assert.equal(file, path.join(DATA, name));
      assert.ok(names.includes(name));
      reads.push(name);
      const saved = state.files[name];
      const value = Array.isArray(saved) ? saved.shift() : saved;
      if (value instanceof Error) throw value;
      if (value === undefined) throw ioError('ENOENT');
      return value;
    },
    unlinkSync: () => assert.fail('停止側は排他のない PID ファイルを削除しない'),
  };
  let exitCode;
  let result;
  const events = {};
  const runner = {
    argv: ['node', DEV, '--stop'], env: {}, pid: 999, platform: 'win32', execPath: process.execPath,
    cwd: () => __dirname,
    on: (name, fn) => { events[name] = fn; },
    exit: (code) => { exitCode = code; events.exit?.(code); },
  };
  let escaped = false;
  const block = () => { escaped = true; throw new Error('隔離外の接続またはプロセス操作'); };
  t.mock.method(require('node:net').Socket.prototype, 'connect', block);
  const fakeChild = {
    execSync: block,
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
      state.posts++;
      state.onPost?.(remove);
      return { status: 0, stdout: String(state.httpStatus ?? 200) };
    },
  };
  const readTableSync = () => {
    calls.push('table');
    ++state.tableReads;
    if (state.tableReads === state.tableFailure ||
        (state.tableReads === 3 && state.sweepTableFailure) ||
        (state.tableReads === 4 && state.finalTableFailure)) throw new Error('一覧を取得できない');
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
  const factory = new Proxy({}, { get: () => () => ({}) });
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const resolve = createRequire(file).resolve;
    const fakeRequire = (id) => {
      if (['fs', 'node:fs'].includes(id)) return fakeFs;
      if (['path', 'node:path'].includes(id)) return path;
      if (['child_process', 'node:child_process'].includes(id)) return fakeChild;
      if (/^(?:node:)?(?:https?|net|tls)$/.test(id)) return { request: block, get: block, connect: block };
      if (id.endsWith('/verified-kill.cjs')) return { ...vk, readTableSync };
      if (id.endsWith('/dev-owner.cjs')) return fakeOwner;
      if (id === './dev-session-log.cjs') {
        return { createDevSessionLog: () => ({ wrapConsole: noop, appendDevEvent: noop, startHeartbeat: noop }) };
      }
      if (id === './dev-stack/lifecycle/index.cjs') {
        return { createFileWatcher: () => ({}), createShutdown: ({ state: stack }) => ({
          cleanupSync: () => { if (!stack.isCleaningUp) calls.push('legacy cleanup'); },
        }) };
      }
      if (id === './dev-stack/index.cjs') return {
        createProcessIdentity: () => ({}),
        createStrayHelperKillers: () => ({}),
        createGhostSocket: () => ({}),
        createPortKillers: () => ({}),
        createPortFreer: () => ({}),
        createPidFiles: load(resolve('./dev-stack/pid-files.cjs')).createPidFiles,
        createStrayBunKillers: () => ({}),
        createPrismaPrepare: () => ({}),
      };
      if (id === './dev-stop.cjs') {
        const stop = load(resolve(id));
        return { ...stop, stopFromCli: (opts) => (result = stop.stopFromCli(opts)) };
      }
      if (id === './dev-stack/pid-files.cjs') return load(resolve(id));
      if (id === './port-query.cjs') return {};
      if (id.startsWith('./')) return factory;
      return block();
    };
    const log = (...args) => logs.push(args.join(' '));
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
  return { ...state, exitCode, result };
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
      const r = runCli(t, (s) => {
        s.files = { [file]: Array.isArray(value) ? value.slice() : value };
        s.rows = file === 'dev.pid' && Array.isArray(value) ? [row(100)] : [];
        s.ports.clear();
      }, header);
      assert.equal(r.exitCode, code, r.logs.join('\n'));
      assert.equal(r.result.ok, code === 0);
      assert.ok(names.every((name) => r.reads.includes(name)));
      assert.ok(r.logs.some((line) => line.includes('confirm-port 3000')));
      assert.ok(r.logs.some((line) => line.includes('confirm-port 3001')));
      assert.equal(r.reads.filter((n) => n === file).length, value === undefined || Array.isArray(value) ||
        name === '旧形式' ? 2 : 1);
    });
  }
  for (const [name, setup, code, reason] of [
    ['全対象の終了', (s) => { s.onPost = (remove) => { remove(200); remove(201); }; }, 0],
    ['PID 再利用', (s) => { s.rows[0].birth = '999'; s.rows[1].ppid = 0; s.rows[4].ppid = 0; }, 0, 'protected'],
    ['親が先に消えて子孫だけ残る', (s) => {
      s.onPost = (remove) => { remove(200); remove(201); };
      s.remain = 202;
    }, 1, 'pid=202'],
    ['停止拒否', (s) => { s.denied = 302; }, 1, 'access-denied'],
    ['停止の時間切れ', (s) => { s.timeout = 302; }, 1, 'kill-timeout'],
    ['全体の時間切れ', (s) => { s.expire = 100; }, 1, 'budget-exceeded'],
    ['事前の一覧取得失敗', (s) => { s.tableFailure = 1; }, 1, '一覧を取得できない'],
    ['残存掃除の一覧取得失敗', (s) => { s.sweepTableFailure = true; }, 1, '一覧を取得できない'],
    ['最終一覧の取得失敗', (s) => { s.finalTableFailure = true; }, 1, '一覧を取得できない'],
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
      '全対象の終了・接続済み ' + line, (s) => { s.onPost = (remove) => { remove(200); remove(201); }; s.extraLines = [line]; }, 0,
    ]),
    ['途中で切れた UDP 行', (s) => { s.extraLines = ['UDP 127.0.0.1:49664 127.0.0.1:49664']; }, 1, 'netstat'],
    ['余分な列の UDP 行', (s) => { s.extraLines = ['UDP 0.0.0.0:55897 192.0.2.1:443 LISTENING 900']; }, 1, 'netstat'],
  ]) {
    test(header[0] + ': 停止結果のケース表 ' + name, (t) => {
      const r = runCli(t, setup, header);
      const log = r.logs.join('\n');
      assert.equal(r.exitCode, code, log);
      assert.equal(r.result.ok, code === 0);
      assert.ok(!r.calls.includes('legacy cleanup'));
      for (const phrase of ['stop frontend.pid', 'stop backend.pid', 'sweep-strays', 'confirm-port 3000', 'confirm-port 3001']) {
        assert.ok(log.includes(phrase), log);
      }
      if (reason) assert.ok(log.includes(reason), log);
      if (name.startsWith('全対象の終了')) {
        assert.deepEqual(r.rows, []);
        assert.equal(r.ports.size, 0);
        assert.equal(r.calls.filter((call) => call === 'post').length, 1);
        assert.ok(r.calls.indexOf('kill 100') < r.calls.indexOf('post'));
        assert.ok(r.calls.indexOf('kill 300') < r.calls.indexOf('kill 202'));
      }
      if (name === 'PID 再利用') assert.deepEqual(r.rows.map(({ pid }) => pid), [100]);
      if (name === '全体の時間切れ') assert.deepEqual(r.calls.filter((c) => c.startsWith('kill')), ['kill 100']);
      if (name === '身元未確認のバックエンド候補') assert.equal(r.posts, 0);
      if (name === '空きポートでも postcss が残る') {
        assert.deepEqual(Array.from(r.result.busyPorts), []);
        assert.ok(r.result.steps.some((s) => s.targets?.some((target) => target.pid === 302 && target.why === 'still-running')));
      }
      for (const pid of [900, 999]) assert.ok(!r.calls.includes('kill ' + pid));
    });
  }
}
for (const timing of ['未起動', '同一記録', '終了前', '読取直後', '削除直前', '不在', 'EIO', '破損', '二重終了']) {
  test('通常終了は排他のない起動元記録を保持する: ' + timing, (t) => {
    let generation = 0;
    t.mock.method(vk, 'readIdentitySync', () => ({ ...row(process.pid), birth: String(++generation) }));
    const pidFile = path.join(DATA, 'dev.pid'), records = new Map();
    let expected, deletes = 0;
    const makeFiles = () => createPidFiles({
      dataDir: DATA, log: { warn: noop },
      fs: {
        mkdirSync: noop,
        readFileSync(file) {
          const saved = records.get(file);
          if (timing === 'EIO') throw ioError('EIO');
          if (saved === undefined) throw ioError('ENOENT');
          if (timing === '読取直後') next.writeOwnerFile();
          return saved;
        },
        writeFileSync: (file, body) => { expected = body; records.set(file, body); },
        unlinkSync: (file) => { if (timing === '削除直前') next.writeOwnerFile(); deletes++; records.delete(file); },
      },
    });
    const files = makeFiles(), next = makeFiles();
    if (timing !== '未起動') files.writeOwnerFile();
    if (['未起動', '終了前'].includes(timing)) next.writeOwnerFile();
    if (timing === '不在') { records.delete(pidFile); expected = undefined; }
    if (timing === '破損') { records.set(pidFile, '{'); expected = '{'; }
    files.removeOwnerFileIfMine();
    if (timing === '二重終了') { next.writeOwnerFile(); files.removeOwnerFileIfMine(); }
    assert.equal(records.get(pidFile), expected, '後発の起動記録も終了済みの記録も失わない');
    assert.equal(deletes, 0, '排他なしでは確認済み記録も削除しない');
  });
}
