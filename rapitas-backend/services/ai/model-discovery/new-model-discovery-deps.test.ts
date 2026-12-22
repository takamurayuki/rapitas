/**
 * new-model-discovery-deps tests (real SQLite)
 *
 * Runs the production dependencies against a temporary SQLite database: the
 * 24-hour modelName window, and role rewrites that count only rows really updated.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { runDailyModelDiscovery } from './new-model-discovery';
import { useScratchDir, type ScratchDir } from './new-model-discovery.fixtures';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-model-deps-'));
const db = new PrismaClient({
  datasources: { db: { url: `file:${join(dir, 'models.db').replaceAll('\\', '/')}` } },
});
await db.$executeRawUnsafe(
  'CREATE TABLE AgentExecution (id INTEGER PRIMARY KEY, modelName TEXT, createdAt INTEGER)',
);
await db.$executeRawUnsafe(
  'CREATE TABLE WorkflowRoleConfig (id INTEGER PRIMARY KEY, role TEXT, modelId TEXT, updatedAt INTEGER)',
);
mock.module('../../../config/database', () => ({ prisma: db }));
const { createDefaultDeps } = await import('./new-model-discovery-deps');

const NOW = new Date('2026-12-22T08:00:00.000Z');
let scratch: ScratchDir;
beforeEach(async () => {
  scratch = useScratchDir();
  await db.$executeRawUnsafe('DELETE FROM AgentExecution');
  await db.$executeRawUnsafe('DELETE FROM WorkflowRoleConfig');
});
afterEach(() => scratch.cleanup());
afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const addExecution = (modelName: string | null, at = NOW) =>
  db.$executeRawUnsafe(
    'INSERT INTO AgentExecution (modelName, createdAt) VALUES (?, ?)',
    modelName,
    at.getTime(),
  );
const addRole = (role: string, modelId: string) =>
  db.$executeRawUnsafe(
    'INSERT INTO WorkflowRoleConfig (role, modelId, updatedAt) VALUES (?, ?, ?)',
    role,
    modelId,
    NOW.getTime(),
  );

describe('createDefaultDeps against SQLite', () => {
  it('dry run finds opus and sonnet 5.6 from the last 24 hours only', async () => {
    for (const id of [
      'claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
    ]) {
      await addExecution(id);
    }
    await addExecution('claude-sonnet-5-9', new Date(NOW.getTime() - 25 * 3600_000));
    await addExecution(null);
    const deps = { ...createDefaultDeps(), probeModelIds: async () => [], now: () => NOW };
    const result = await runDailyModelDiscovery(deps, { dryRun: true });
    expect(result.switches.map((s) => [s.fromModelId, s.toModelId])).toEqual([
      ['claude-opus-5-5', 'claude-opus-5-6'],
      ['claude-sonnet-5-5', 'claude-sonnet-5-6'],
    ]);
    expect(result.candidates).toHaveLength(4);
    expect(existsSync(scratch.overridesPath)).toBe(false);
  });

  it('counts only rows actually updated', async () => {
    await addRole('implementer', 'claude-sonnet-5-5');
    await addRole('planner', 'manual-model');
    const deps = createDefaultDeps();
    expect(await deps.rolesUsing('claude-sonnet-5-5')).toEqual(['implementer']);
    expect(await deps.rewriteRole('planner', 'claude-sonnet-5-5', 'claude-sonnet-5-6')).toBe(0);
    expect(await deps.currentRoleModel('planner')).toBe('manual-model');
    expect(await deps.rewriteRole('implementer', 'claude-sonnet-5-5', 'claude-sonnet-5-6')).toBe(1);
    expect(await deps.currentRoleModel('implementer')).toBe('claude-sonnet-5-6');
    expect(await deps.currentRoleModel('missing')).toBeNull();
  });

  it('a full run writes intent then done for a role and rewrites it', async () => {
    await addExecution('claude-sonnet-5-6');
    await addRole('implementer', 'claude-sonnet-5-5');
    const notices: string[] = [];
    const deps = {
      ...createDefaultDeps(),
      probeModelIds: async () => [],
      hasNotice: async (link: string) => notices.includes(link),
      notify: async (n: { link: string }) => void notices.push(n.link),
      now: () => NOW,
    };
    await runDailyModelDiscovery(deps);
    expect(await deps.currentRoleModel('implementer')).toBe('claude-sonnet-5-6');
    expect(scratch.readHistory().map((h) => `${h.role}:${h.state}`)).toEqual([
      'table:intent',
      'implementer:intent',
      'implementer:done',
      'table:done',
    ]);
    expect(notices).toHaveLength(1);
  });
});
