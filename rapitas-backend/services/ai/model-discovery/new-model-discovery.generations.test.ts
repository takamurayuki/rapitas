/**
 * new-model-discovery generation tests
 *
 * A switch pair (from, to) can be completed more than once: after the overrides
 * file is deleted and the new id is still in use, the next run switches again.
 * Each completion (table done) closes a generation; history, recovery and the
 * notice link are judged per generation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'fs';
import { runDailyModelDiscovery } from './new-model-discovery';
import { recordHistory } from './new-model-recovery';
import {
  makeWorld,
  useScratchDir,
  type FakeWorld,
  type ScratchDir,
} from './new-model-discovery.fixtures';

let scratch: ScratchDir;
beforeEach(() => {
  scratch = useScratchDir();
});
afterEach(() => scratch.cleanup());

const OLD = 'claude-sonnet-5-5';
const NEW = 'claude-sonnet-5-6';
const states = () => scratch.readHistory().map((h) => `${h.role}:${h.state}`);
const count = (s: string) => states().filter((x) => x === s).length;

/** Delete the overrides file and put the role back on the old id (scene 6). */
function resetToDefault(world: FakeWorld): void {
  rmSync(scratch.overridesPath, { force: true });
  world.roles[0].modelId = OLD;
  world.executions = [NEW];
}

async function firstGeneration(init: Partial<FakeWorld> = {}): Promise<FakeWorld> {
  const world = makeWorld({
    executions: [NEW],
    roles: [{ role: 'implementer', modelId: OLD }],
    ...init,
  });
  await runDailyModelDiscovery(world.deps);
  return world;
}

describe('switch generations', () => {
  it('scene 6 records a new generation and notifies again', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    await runDailyModelDiscovery(world.deps);
    expect(states()).toEqual([
      'table:intent',
      'implementer:intent',
      'implementer:done',
      'table:done',
      'table:intent',
      'implementer:intent',
      'implementer:done',
      'table:done',
    ]);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(world.notices.map((n) => n.link)).toEqual([
      `model-switch:${OLD}:${NEW}`,
      `model-switch:${OLD}:${NEW}:gen2`,
    ]);
  });

  it('does not switch again when the new id is not seen', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    world.executions = [];
    const before = scratch.readHistory().length;
    await runDailyModelDiscovery(world.deps);
    expect(scratch.readHistory()).toHaveLength(before);
    expect(world.roles[0].modelId).toBe(OLD);
  });

  it('keeps the first link and numbers later generations', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    await runDailyModelDiscovery(world.deps);
    resetToDefault(world);
    await runDailyModelDiscovery(world.deps);
    expect(world.notices.map((n) => n.link)).toEqual([
      `model-switch:${OLD}:${NEW}`,
      `model-switch:${OLD}:${NEW}:gen2`,
      `model-switch:${OLD}:${NEW}:gen3`,
    ]);
  });

  it('ignores late lines for a closed generation', async () => {
    const world = await firstGeneration();
    const before = scratch.readHistory().length;
    recordHistory(world.deps, OLD, NEW, 'implementer', 'intent');
    recordHistory(world.deps, OLD, NEW, 'implementer', 'done');
    recordHistory(world.deps, OLD, NEW, 'table', 'done');
    expect(scratch.readHistory()).toHaveLength(before);
  });

  it('does not duplicate intents within the open generation', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    world.rewriteFailPoint = 'before-update';
    await runDailyModelDiscovery(world.deps);
    await runDailyModelDiscovery(world.deps);
    expect(count('table:intent')).toBe(2);
    expect(count('implementer:intent')).toBe(2);
  });

  it('recovers an interrupted second generation', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    world.rewriteFailPoint = 'before-update';
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(OLD);
    expect(world.notices).toHaveLength(1);
    world.rewriteFailPoint = null;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(world.notices).toHaveLength(2);
    expect(count('table:done')).toBe(2);
  });

  it('recovers a lost done line in the second generation', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    world.doneAppendFails = true;
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(count('implementer:done')).toBe(1);
    world.doneAppendFails = false;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(count('implementer:done')).toBe(2);
    expect(count('table:done')).toBe(2);
  });

  it('retries a failed second-generation notice', async () => {
    const world = await firstGeneration();
    resetToDefault(world);
    world.notifyFails = true;
    await runDailyModelDiscovery(world.deps);
    expect(world.notices).toHaveLength(1);
    world.notifyFails = false;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.notices.map((n) => n.link)).toEqual([
      `model-switch:${OLD}:${NEW}`,
      `model-switch:${OLD}:${NEW}:gen2`,
    ]);
  });
});
