/**
 * model-discovery/new-model-discovery.fixtures
 *
 * In-memory stand-ins for the daily discovery's dependencies (execution log,
 * probe, role table, notifications) plus a scratch data directory, shared by
 * the discovery tests. Test support only.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { appendModelOverrideHistory } from '../model-tier-table/model-overrides-history';
import { setModelOverridesDirForTest } from '../model-tier-table/model-overrides-store';
import type { DiscoveryDeps, DiscoveryNotice } from './new-model-discovery';

/** A fake world: inputs the tests set, and effects the tests read back. */
export interface FakeWorld {
  deps: DiscoveryDeps;
  executions: string[];
  probe: string[];
  probeFails: boolean;
  /** Where `rewriteRole` throws: before the update, or after it committed. */
  rewriteFailPoint: 'before-update' | 'after-update' | null;
  /** Make appending a `done` history line fail. */
  doneAppendFails: boolean;
  notifyFails: boolean;
  /** A role another process changes between listing and updating. */
  raceRole: string | null;
  roles: { role: string; modelId: string | null }[];
  notices: DiscoveryNotice[];
  now: Date;
}

/**
 * Build a fake world.
 *
 * @param init - Initial inputs / 初期入力
 * @returns The world and its deps / 疑似環境
 */
export function makeWorld(init: Partial<Omit<FakeWorld, 'deps'>> = {}): FakeWorld {
  const world: FakeWorld = {
    executions: [],
    probe: [],
    probeFails: false,
    rewriteFailPoint: null,
    doneAppendFails: false,
    notifyFails: false,
    raceRole: null,
    roles: [],
    notices: [],
    now: new Date('2026-12-22T08:00:00.000Z'),
    ...init,
    deps: undefined as unknown as DiscoveryDeps,
  };
  world.deps = {
    loadExecutionModelIds: async () => [...world.executions],
    probeModelIds: async () => {
      if (world.probeFails) throw new Error('probe failed');
      return [...world.probe];
    },
    rolesUsing: async (modelId) =>
      world.roles.filter((r) => r.modelId === modelId).map((r) => r.role),
    currentRoleModel: async (role) => world.roles.find((r) => r.role === role)?.modelId ?? null,
    rewriteRole: async (role, from, to) => {
      const r = world.roles.find((x) => x.role === role);
      if (!r) return 0;
      if (world.rewriteFailPoint === 'before-update') throw new Error('db down');
      if (world.raceRole === role) r.modelId = 'manual-model'; // changed by someone else just before
      if (r.modelId !== from) return 0;
      r.modelId = to;
      if (world.rewriteFailPoint === 'after-update')
        throw new Error('connection lost after commit');
      return 1;
    },
    appendHistory: (entry) => {
      if (world.doneAppendFails && entry.state === 'done' && entry.role !== 'table') {
        throw new Error('disk full');
      }
      appendModelOverrideHistory(entry);
    },
    hasNotice: async (link) => world.notices.some((n) => n.link === link),
    notify: async (notice) => {
      if (world.notifyFails) throw new Error('notify failed');
      world.notices.push(notice);
    },
    now: () => world.now,
  };
  return world;
}

/** A scratch data directory wired into the overrides store. */
export interface ScratchDir {
  dir: string;
  overridesPath: string;
  historyPath: string;
  readOverrides(): { entries: Array<Record<string, unknown>> };
  readHistory(): Array<Record<string, string>>;
  cleanup(): void;
}

/**
 * Create a scratch directory and point the overrides store at it.
 *
 * @returns Handles to read what was written / 書かれた内容を読む手段
 */
export function useScratchDir(): ScratchDir {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-model-discovery-'));
  setModelOverridesDirForTest(dir);
  const overridesPath = join(dir, 'model-overrides.json');
  const historyPath = join(dir, 'model-overrides-history.ndjson');
  return {
    dir,
    overridesPath,
    historyPath,
    readOverrides: () => JSON.parse(readFileSync(overridesPath, 'utf8')),
    readHistory: () =>
      existsSync(historyPath)
        ? readFileSync(historyPath, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    cleanup: () => {
      setModelOverridesDirForTest(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
