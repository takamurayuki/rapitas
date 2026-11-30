/**
 * windows-priority-process-fixture
 *
 * Test-only OS access (task 1577): handle-based ownership checks before the one
 * `taskkill /T` the stop test is allowed, and Job Object accounting for the cost
 * measurement. Nothing here is used by production code. Run as a script it is
 * the measurement worker.
 */
import { dlopen, FFIType } from 'bun:ffi';
import { spawn, spawnSync } from 'child_process';
import { basename } from 'node:path';
import { spawnLowPriority } from '../process-priority';

const QUERY_AND_SYNCHRONIZE = 0x1000 | 0x00100000;
const SET_QUOTA_AND_TERMINATE = 0x0101;
const WAIT_TIMEOUT = 0x102;
const FILETIME_EPOCH_MS = 11_644_473_600_000n;
const CLOCK_TICK_MS = 16;
const MAX_CHAIN = 6;

function openLibraries() {
  const { ptr, u32, i32, pointer } = { ...FFIType, pointer: FFIType.ptr };
  const kernel = dlopen('kernel32.dll', {
    OpenProcess: { args: [u32, i32, u32], returns: pointer },
    CloseHandle: { args: [pointer], returns: i32 },
    WaitForSingleObject: { args: [pointer, u32], returns: u32 },
    GetProcessTimes: { args: [pointer, ptr, ptr, ptr, ptr], returns: i32 },
    QueryFullProcessImageNameW: { args: [pointer, u32, ptr, ptr], returns: i32 },
    CreateJobObjectW: { args: [pointer, pointer], returns: pointer },
    AssignProcessToJobObject: { args: [pointer, pointer], returns: i32 },
    QueryInformationJobObject: { args: [pointer, i32, ptr, u32, pointer], returns: i32 },
    GetLastError: { args: [], returns: u32 },
  }).symbols;
  const nt = dlopen('ntdll.dll', {
    NtQueryInformationProcess: { args: [pointer, i32, ptr, u32, pointer], returns: i32 },
  }).symbols;
  return { kernel, nt };
}

let cached: ReturnType<typeof openLibraries> | undefined;
// Loaded lazily: importing this file must work on Linux.
const libs = () => (cached ??= openLibraries());

/** A process held open by an OS handle, so its PID cannot be reused meanwhile. */
export interface HeldProcess {
  pid: number;
  parentPid: number;
  birthMs: number;
  exe: string;
  alive: () => boolean;
  close: () => void;
}

/**
 * Open a process and read its identity from the handle.
 *
 * @param pid - Process id. / PID
 * @returns The held process, or null when it cannot be read. / 開けなければ null
 */
export function holdProcess(pid: number): HeldProcess | null {
  const { kernel, nt } = libs();
  const handle = kernel.OpenProcess(QUERY_AND_SYNCHRONIZE, 0, pid);
  if (!handle) return null;
  const times = [0, 1, 2, 3].map(() => new BigUint64Array(1));
  const name = new Uint16Array(1024);
  const length = new Uint32Array([name.length]);
  const basic = new BigUint64Array(6);
  const ok =
    kernel.GetProcessTimes(handle, times[0]!, times[1]!, times[2]!, times[3]!) &&
    kernel.QueryFullProcessImageNameW(handle, 0, name, length) &&
    nt.NtQueryInformationProcess(handle, 0, basic, basic.byteLength, null) === 0;
  if (!ok) {
    kernel.CloseHandle(handle);
    return null;
  }
  return {
    pid,
    parentPid: Number(basic[5]),
    birthMs: Number(times[0]![0]! / 10_000n - FILETIME_EPOCH_MS),
    exe: basename(String.fromCharCode(...name.subarray(0, length[0]))).toLowerCase(),
    alive: () => kernel.WaitForSingleObject(handle, 0) === WAIT_TIMEOUT,
    close: () => void kernel.CloseHandle(handle),
  };
}

/** What a ready notice from a fixture process says about itself. */
export interface Notice {
  token: string;
  pid: number;
  ppid: number;
}

/** What the test knows about the tree it started. */
export interface OwnedTree {
  rootPid: number;
  rootExe: string;
  spawnedAt: number;
  token: string;
}

/** Collaborators of stopOwnedTree, injectable for tests. */
export interface StopDeps {
  hold?: (pid: number) => HeldProcess | null;
  kill?: (rootPid: number) => number | null;
}

/** Result of one stop attempt. */
export interface StopOutcome {
  called: boolean;
  reason: string | null;
  exitCode: number | null;
  allExited: boolean;
  pids: number[];
}

function taskkillTree(rootPid: number): number | null {
  const exe = `${process.env.SystemRoot}\\System32\\taskkill.exe`;
  return spawnSync(exe, ['/F', '/T', '/PID', String(rootPid)], { windowsHide: true }).status;
}

function ownershipFailure(
  tree: OwnedTree,
  notices: Notice[],
  hold: (pid: number) => HeldProcess | null,
  held: Map<number, HeldProcess>,
): string | null {
  const get = (pid: number): HeldProcess | null => {
    const found = held.get(pid) ?? hold(pid);
    if (found) held.set(pid, found);
    return found;
  };
  if (notices.length < 2) return 'missing-notice';
  if (notices.some((n) => n.token !== tree.token)) return 'token-mismatch';
  const root = get(tree.rootPid);
  if (!root) return 'root-unavailable';
  if (root.exe !== basename(tree.rootExe).toLowerCase()) return 'root-exe-mismatch';
  const born = root.birthMs - tree.spawnedAt;
  if (born < -CLOCK_TICK_MS || root.birthMs > Date.now()) return 'root-birth-mismatch';
  for (const notice of notices) {
    let current = get(notice.pid);
    if (!current || current.parentPid !== notice.ppid) return 'parent-mismatch';
    // Walk up to the root; a child is never older than its parent.
    for (let hop = 0; current.pid !== tree.rootPid; hop += 1) {
      const parent: HeldProcess | null = get(current.parentPid);
      if (!parent || hop >= MAX_CHAIN) return 'chain-broken';
      if (current.birthMs < parent.birthMs) return 'birth-order';
      current = parent;
    }
  }
  return null;
}

/**
 * Stop a tree this test started with one `taskkill /F /T`, only after every
 * process in it is proven to be ours and still alive. Never retries.
 *
 * @param tree - Root pid, executable, spawn time and token. / 起動した木
 * @param notices - Ready notices of the descendants. / 子孫の通知
 * @param deps - Test injection. / テスト用差し替え
 * @returns Whether it was called and whether every held process ended. / 結果
 */
export async function stopOwnedTree(
  tree: OwnedTree,
  notices: Notice[],
  deps: StopDeps = {},
): Promise<StopOutcome> {
  const held = new Map<number, HeldProcess>();
  try {
    let reason = ownershipFailure(tree, notices, deps.hold ?? holdProcess, held);
    if (!reason && [...held.values()].some((p) => !p.alive())) reason = 'exited-before-stop';
    const pids = [...held.keys()];
    if (reason) return { called: false, reason, exitCode: null, allExited: false, pids };
    const exitCode = (deps.kill ?? taskkillTree)(tree.rootPid);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && [...held.values()].some((p) => p.alive())) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const allExited = [...held.values()].every((p) => !p.alive());
    return { called: true, reason: null, exitCode, allExited, pids };
  } finally {
    for (const entry of held.values()) entry.close();
  }
}

/** One row of a fake process table: parent PID, birth, executable. */
export type FakeRow = [number, number, string];

/**
 * A `hold` over a fake process table, for the ownership cases.
 *
 * @param rows - Table by PID. / PID ごとの行
 * @param alive - Liveness per PID. / 生存判定
 * @returns A replacement for holdProcess. / holdProcess の代わり
 */
export function fakeHold(
  rows: Record<number, FakeRow>,
  alive: (pid: number) => boolean = () => true,
): (pid: number) => HeldProcess | null {
  return (pid) => {
    const row = rows[pid];
    if (!row) return null;
    const [parentPid, birthMs, exe] = row;
    return { pid, parentPid, birthMs, exe, alive: () => alive(pid), close: () => {} };
  };
}

/**
 * A consistent fake tree (root 10 → 11 → 12) for the ownership cases.
 *
 * @returns Birth, owned tree, notices and process table. / 偽の木
 */
export function fakeOwnedTree() {
  const born = Date.now() - 1000;
  const tree: OwnedTree = { rootPid: 10, rootExe: 'cmd.exe', spawnedAt: born, token: 't' };
  const notices: Notice[] = [
    { token: 't', pid: 11, ppid: 10 },
    { token: 't', pid: 12, ppid: 11 },
  ];
  const table: Record<number, FakeRow> = {
    10: [1, born, 'cmd.exe'],
    11: [10, born + 10, 'bun.exe'],
    12: [11, born + 20, 'bun.exe'],
  };
  return { born, tree, notices, table };
}

/** Process count and CPU time of everything a worker started. */
export interface JobUsage {
  /** Processes created in the job, without the worker itself. */
  processes: number;
  cpuSeconds: number;
}

/**
 * Run the measurement worker inside its own Job Object.
 *
 * @param launches - Sequential launches (0 = idle baseline). / 起動回数
 * @param command - Shell command to launch. / 起動するコマンド
 * @param refuse - Test injection: act as if the assignment was refused. / 割当拒否の注入
 * @returns Job accounting after the worker ended. / Job の集計
 * @throws {Error} When the worker cannot be put in a job; no load is started. / 割当失敗時
 */
export async function measureInJob(
  launches: number,
  command = 'ver >nul',
  refuse = false,
): Promise<JobUsage> {
  const { kernel } = libs();
  const worker = spawn(process.execPath, [import.meta.path, String(launches), command], {
    stdio: ['pipe', 'ignore', 'inherit'],
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => worker.once('close', resolve));
  const job = kernel.CreateJobObjectW(null, null);
  const handle = kernel.OpenProcess(SET_QUOTA_AND_TERMINATE, 0, worker.pid as number);
  try {
    if (refuse || !job || !handle || !kernel.AssignProcessToJobObject(job, handle)) {
      const error = kernel.GetLastError();
      worker.stdin?.end(); // no "go": the worker ends without starting any load
      await closed;
      throw new Error(`Job Object assignment failed (GetLastError=${error})`);
    }
    worker.stdin?.end('go\n');
    const code = await closed;
    if (code !== 0) throw new Error(`measurement worker exited ${code}`);
    const info = new BigUint64Array(6);
    if (!kernel.QueryInformationJobObject(job, 1, info, info.byteLength, null)) {
      throw new Error(`Job Object query failed (GetLastError=${kernel.GetLastError()})`);
    }
    const total = new Uint32Array(info.buffer)[9]!;
    return { processes: total - 1, cpuSeconds: Number(info[0]! + info[1]!) / 10_000_000 };
  } finally {
    if (handle) kernel.CloseHandle(handle);
    if (job) kernel.CloseHandle(job);
  }
}

async function worker(launches: number, command: string): Promise<void> {
  // 親試験が解放前に終了しても、待機ワーカーを残さない。
  setTimeout(() => process.exit(124), 55_000).unref();
  const input = await new Response(Bun.stdin.stream()).text();
  if (!input.startsWith('go')) return;
  for (let i = 0; i < launches; i += 1) {
    await new Promise<void>((resolve, reject) => {
      const child = spawnLowPriority(
        command,
        [],
        { shell: true, windowsHide: true, stdio: 'ignore' },
        'RAPITAS_VERIFY_QUIET',
        // The identity read is not a priority launch, so it is kept out.
        { platform: process.platform, readIdentity: async () => null },
      );
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    });
  }
}

if (import.meta.main) await worker(Number(process.argv[2]), process.argv[3]!);
