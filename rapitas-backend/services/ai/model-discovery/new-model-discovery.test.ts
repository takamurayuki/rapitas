/**
 * new-model-discovery tests
 *
 * Scenes 1-4 and 8 of the daily discovery (switch, idempotence, new family,
 * older version, unusable ids) plus the dry run used for acceptance check 3.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'fs';
import { findModelEntry } from '../model-tier-table/tier-table';
import { runDailyModelDiscovery } from './new-model-discovery';
import { makeWorld, useScratchDir, type ScratchDir } from './new-model-discovery.fixtures';

let scratch: ScratchDir;
beforeEach(() => {
  scratch = useScratchDir();
});
afterEach(() => scratch.cleanup());

describe('runDailyModelDiscovery', () => {
  it('scene 1: switches sonnet 5.5 to 5.6, moves roles, records history and notifies once', async () => {
    const world = makeWorld({
      executions: ['claude-sonnet-5-5', 'claude-sonnet-5-6'],
      roles: [
        { role: 'implementer', modelId: 'claude-sonnet-5-5' },
        { role: 'reviewer', modelId: 'claude-opus-5-5' },
      ],
    });
    const result = await runDailyModelDiscovery(world.deps);

    expect(result.switches.map((s) => [s.fromModelId, s.toModelId])).toEqual([
      ['claude-sonnet-5-5', 'claude-sonnet-5-6'],
    ]);
    const rows = scratch.readOverrides().entries;
    const old = rows.find((r) => r.modelId === 'claude-sonnet-5-5');
    const next = rows.find((r) => r.modelId === 'claude-sonnet-5-6');
    expect(old).toMatchObject({ status: 'deprecated', aliases: [], cliAlias: null });
    expect(next).toMatchObject({ status: 'current', aliases: ['sonnet'], cliAlias: 'sonnet' });
    expect(JSON.stringify(next?.unverified)).toContain('未確認');
    expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-6');
    expect(world.roles).toEqual([
      { role: 'implementer', modelId: 'claude-sonnet-5-6' },
      { role: 'reviewer', modelId: 'claude-opus-5-5' },
    ]);
    expect(scratch.readHistory().map((h) => [h.role, h.state, h.fromModelId, h.toModelId])).toEqual(
      [
        ['table', 'intent', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
        ['implementer', 'intent', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
        ['implementer', 'done', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
        ['table', 'done', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
      ],
    );
    expect(world.notices).toHaveLength(1);
    expect(world.notices[0].title).toContain('claude-sonnet-5-5');
    expect(world.notices[0].title).toContain('claude-sonnet-5-6');
    expect(world.notices[0].message).toContain('料金は未確認');
  });

  it('creates overrides file on first switch', async () => {
    expect(existsSync(scratch.overridesPath)).toBe(false);
    await runDailyModelDiscovery(makeWorld({ executions: ['claude-haiku-5-6'] }).deps);
    expect(existsSync(scratch.overridesPath)).toBe(true);
  });

  it('scene 2 / second run is idempotent', async () => {
    const world = makeWorld({
      executions: ['claude-sonnet-5-6'],
      roles: [{ role: 'implementer', modelId: 'claude-sonnet-5-5' }],
    });
    await runDailyModelDiscovery(world.deps);
    const before = scratch.readOverrides();
    const histBefore = scratch.readHistory().length;
    const second = await runDailyModelDiscovery(world.deps);
    expect(second.switches).toEqual([]);
    expect(scratch.readOverrides()).toEqual(before);
    expect(scratch.readHistory()).toHaveLength(histBefore);
    expect(world.notices).toHaveLength(1);
  });

  it('scene 3 / new family notifies once', async () => {
    const world = makeWorld({ executions: ['claude-mythos-5-2'] });
    const first = await runDailyModelDiscovery(world.deps);
    await runDailyModelDiscovery(world.deps);
    expect(first.switches).toEqual([]);
    expect(first.newFamilies).toEqual(['claude-mythos-5-2']);
    expect(existsSync(scratch.overridesPath)).toBe(false);
    expect(world.notices).toHaveLength(1);
    expect(world.notices[0].title).toContain('claude-mythos-5-2');
    expect(world.notices[0].message).toContain('model-overrides.json');
  });

  it('scene 4 / older version is ignored', async () => {
    const world = makeWorld({ executions: ['claude-sonnet-5-4'] });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.switches).toEqual([]);
    expect(result.newFamilies).toEqual([]);
    expect(existsSync(scratch.overridesPath)).toBe(false);
    expect(world.notices).toHaveLength(0);
  });

  it('same version is ignored', async () => {
    const world = makeWorld({ executions: ['claude-sonnet-5-5'] });
    expect((await runDailyModelDiscovery(world.deps)).switches).toEqual([]);
  });

  it('scene 8 / invalid id is not a candidate', async () => {
    const world = makeWorld({
      executions: ['my-local-model', 'sonnet', 'Sonnet 5.6', ''],
      probe: ['llama3'],
    });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.candidates).toEqual([]);
    expect(world.notices).toHaveLength(0);
    expect(existsSync(scratch.overridesPath)).toBe(false);
  });

  it('dated and single digit ids are ignored', async () => {
    const world = makeWorld({
      executions: ['claude-haiku-4-5-20251001', 'claude-sonnet-5-20260101', 'claude-sonnet-6'],
    });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.candidates).toEqual([]);
  });

  it('compares minor versions numerically', async () => {
    const world = makeWorld({ executions: ['claude-sonnet-5-10', 'claude-sonnet-5-6'] });
    const result = await runDailyModelDiscovery(world.deps, { dryRun: true });
    expect(result.switches.map((s) => s.toModelId)).toEqual(['claude-sonnet-5-10']);
  });

  it('switches only to the newest candidate', async () => {
    const world = makeWorld({
      executions: ['claude-sonnet-5-6'],
      probe: ['claude-sonnet-5-7'],
      roles: [{ role: 'implementer', modelId: 'claude-sonnet-5-5' }],
    });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.switches.map((s) => s.toModelId)).toEqual(['claude-sonnet-5-7']);
    expect(findModelEntry('claude-sonnet-5-6')).toBeNull();
    expect(world.roles[0].modelId).toBe('claude-sonnet-5-7');
  });

  it('switches multiple families independently', async () => {
    const world = makeWorld({ executions: ['claude-opus-5-6', 'claude-sonnet-5-6'] });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.switches.map((s) => s.toModelId).sort()).toEqual([
      'claude-opus-5-6',
      'claude-sonnet-5-6',
    ]);
    expect(findModelEntry('opus')?.modelId).toBe('claude-opus-5-6');
    expect(findModelEntry('sonnet')?.modelId).toBe('claude-sonnet-5-6');
  });

  it('probe failure falls back to executions', async () => {
    const world = makeWorld({ executions: ['claude-sonnet-5-6'], probeFails: true });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.switches).toHaveLength(1);
  });

  it('no candidates changes nothing', async () => {
    const world = makeWorld({ roles: [{ role: 'implementer', modelId: 'claude-sonnet-5-5' }] });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.candidates).toEqual([]);
    expect(world.roles[0].modelId).toBe('claude-sonnet-5-5');
    expect(world.notices).toHaveLength(0);
    expect(existsSync(scratch.historyPath)).toBe(false);
  });

  it('dry run writes nothing (acceptance 3: opus/sonnet 5.5 and 5.6 rows)', async () => {
    const world = makeWorld({
      executions: ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
      roles: [{ role: 'implementer', modelId: 'claude-sonnet-5-5' }],
    });
    const result = await runDailyModelDiscovery(world.deps, { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.switches.map((s) => [s.family, s.fromModelId, s.toModelId])).toEqual([
      ['opus', 'claude-opus-5-5', 'claude-opus-5-6'],
      ['sonnet', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
    ]);
    expect(existsSync(scratch.overridesPath)).toBe(false);
    expect(existsSync(scratch.historyPath)).toBe(false);
    expect(world.notices).toHaveLength(0);
    expect(world.roles[0].modelId).toBe('claude-sonnet-5-5');
  });
});
