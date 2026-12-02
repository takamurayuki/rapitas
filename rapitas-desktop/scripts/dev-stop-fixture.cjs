/**
 * dev-stop fixture
 *
 * A fake dev stack for the dev-stop tests: the original dev.js, the backend
 * shell (bun + agent-worker) and the frontend shell (Next.js + postcss worker),
 * with every dependency of stopDevStack recorded. Starts no real process.
 */
'use strict';

const BACKEND = 3001;
const FRONTEND = 3000;

/**
 * Build a fake dev stack: the original dev.js, the backend shell (bun + agent-worker)
 * and the frontend shell (Next.js + postcss worker), plus the calls made.
 *
 * @param {{files?: object, refuse?: string[], throwOn?: string[], status?: number | null, backendExitsOnRequest?: boolean, deps?: object}} [over] - Overrides / 上書き
 * @returns {{calls: string[], deps: object, alive: Function, procs: Map, listening: Map, files: object, tick: Function}} Fake stack / 偽の環境
 */
function world(over = {}) {
  const calls = [];
  const procs = new Map();
  const add = (pid, name, parent = 0) => procs.set(pid, { name, parent, alive: true });
  add(100, 'dev.js');
  add(200, 'backend-shell', 100);
  add(201, 'bun backend', 200);
  add(202, 'agent-worker', 201);
  add(300, 'frontend-shell', 100);
  add(301, 'next dev', 300);
  add(302, 'postcss worker', 301);
  const listening = new Map([
    [BACKEND, 201],
    [FRONTEND, 301],
  ]);
  const files = {
    'dev.pid': { pid: 100, birth: '1', exe: 'node.exe' },
    'backend.pid': { pid: 200, birth: '2', exe: 'cmd.exe' },
    'frontend.pid': { pid: 300, birth: '3', exe: 'cmd.exe' },
    ...over.files,
  };
  const kill = (pid, tree, targets, spec = 'pid-file') => {
    const p = procs.get(pid);
    const result = p?.alive ? 'killed' : 'gone';
    targets?.push({ spec, pid, result, why: null, disposition: 'settled' });
    if (result === 'gone') return result;
    p.alive = false;
    if (tree) {
      for (const [c, q] of procs) {
        if (q.parent === pid && q.alive) kill(c, true, targets, 'descendant');
      }
    }
    return result;
  };
  let clock = 0;
  const deps = {
    selfPid: 999,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
    log: () => {},
    readPidFile: (name) => (name in files ? files[name] : null),
    removePidFile: (name) => {
      calls.push(`rm ${name}`);
      delete files[name];
    },
    killPidFile: (info, { name, tree }) => {
      calls.push(`kill-file ${name} tree=${tree}`);
      if (over.refuse?.includes(name)) {
        return {
          result: 'refused',
          failed: false,
          targets: [
            {
              spec: 'pid-file',
              pid: info.pid,
              result: 'refused',
              why: 'birth-mismatch',
              disposition: 'protected',
            },
          ],
        };
      }
      if (over.throwOn && over.throwOn.includes(name)) throw new Error('kill failed');
      const targets = [];
      const result = kill(info.pid, tree, targets);
      return { result, failed: false, targets };
    },
    httpPostStatus: (port, route) => {
      calls.push(`post ${port}${route}`);
      const status = over.status === undefined ? 200 : over.status;
      if (status === 200 && over.backendExitsOnRequest !== false) {
        procs.get(201).alive = false;
        procs.get(202).alive = false;
      }
      return status;
    },
    isListening: (port) => {
      calls.push(`listen ${port}`);
      const pid = listening.get(port);
      return pid !== undefined && procs.has(pid) && procs.get(pid).alive;
    },
    listeningPids: (port) => {
      const pid = listening.get(port);
      return pid !== undefined && procs.get(pid) && procs.get(pid).alive ? [pid] : [];
    },
    isRapitasOwned: (pid) => !(over.foreign || []).includes(pid),
    killPid: (pid) => {
      calls.push(`kill-pid ${pid}`);
      kill(pid, true);
    },
    sweepStrays: () => calls.push('sweep'),
    ...over.deps,
  };
  const alive = (pid) => procs.get(pid).alive;
  return {
    calls,
    deps,
    alive,
    procs,
    listening,
    files,
    tick: (ms) => {
      clock += ms;
    },
  };
}

module.exports = { world, BACKEND, FRONTEND };
