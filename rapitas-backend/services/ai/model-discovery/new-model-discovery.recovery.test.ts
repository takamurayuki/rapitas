/**
 * new-model-discovery recovery tests
 *
 * The history keeps intent/done lines per role; only pairs with an intent and
 * no done are recovered, and a broken overrides file is never rewritten.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { appendModelOverrideHistory } from '../model-tier-table/model-overrides-history';
import { writeModelOverrides } from '../model-tier-table/model-overrides-store';
import { getEffectiveTable } from '../model-tier-table/tier-table';
import { runDailyModelDiscovery } from './new-model-discovery';
import { makeWorld, useScratchDir, type ScratchDir } from './new-model-discovery.fixtures';

let scratch: ScratchDir;
beforeEach(() => {
  scratch = useScratchDir();
});
afterEach(() => scratch.cleanup());

const states = () => scratch.readHistory().map((h) => `${h.role}:${h.state}`);
const OLD = 'claude-sonnet-5-5';
const NEW = 'claude-sonnet-5-6';
const implementer = (modelId = OLD) => [{ role: 'implementer', modelId }];

describe('runDailyModelDiscovery history states', () => {
  it('history keeps intent and done states for the same role', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    expect(states()).toEqual([
      'table:intent',
      'implementer:intent',
      'implementer:done',
      'table:done',
    ]);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(world.notices).toHaveLength(1);
  });

  it('failure before rewrite is recovered', async () => {
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'before-update',
    });
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(OLD);
    expect(states()).toEqual(['table:intent', 'implementer:intent']); // no table done while a role is unfinished
    expect(world.notices).toHaveLength(0);
    world.rewriteFailPoint = null;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(states()).toContain('implementer:done');
    expect(world.notices).toHaveLength(1);
  });

  it('failure right after rewrite writes done only', async () => {
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'after-update',
    });
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(states()).not.toContain('implementer:done');
    world.rewriteFailPoint = 'before-update'; // a second rewrite must not even be attempted
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(states().filter((s) => s === 'implementer:done')).toHaveLength(1);
    expect(world.notices).toHaveLength(1);
  });

  it('done append failure is recovered next day', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer(), doneAppendFails: true });
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(states()).not.toContain('implementer:done');
    world.doneAppendFails = false;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(states()).toContain('implementer:done');
    expect(world.notices).toHaveLength(1);
  });

  it('zero updated rows writes no done', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer(), raceRole: 'implementer' });
    await runDailyModelDiscovery(world.deps);
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe('manual-model');
    expect(states()).toContain('implementer:intent');
    expect(states()).not.toContain('implementer:done');
  });

  it('manually changed role is left alone', async () => {
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'before-update',
    });
    await runDailyModelDiscovery(world.deps);
    world.roles[0].modelId = 'manual-model';
    world.rewriteFailPoint = null;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe('manual-model');
    expect(states()).not.toContain('implementer:done');
  });

  it('completed pair is not reapplied', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    world.roles[0].modelId = OLD; // a person moved it back
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(OLD);
  });

  it('legacy history rows without state are ignored', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    const legacy = (role: string) =>
      JSON.stringify({ at: '2026-12-21T00:00:00.000Z', fromModelId: OLD, toModelId: NEW, role });
    writeFileSync(scratch.historyPath, `${legacy('table')}\n${legacy('implementer')}\n`);
    world.roles[0].modelId = OLD;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(OLD);
    expect(scratch.readHistory()).toHaveLength(2);
  });

  it('does not duplicate intent on second run', async () => {
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'before-update',
    });
    await runDailyModelDiscovery(world.deps);
    await runDailyModelDiscovery(world.deps);
    expect(states().filter((s) => s === 'table:intent')).toHaveLength(1);
    expect(states().filter((s) => s === 'implementer:intent')).toHaveLength(1);
  });

  it('resumes switch when only intent exists', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer() });
    writeFileSync(
      scratch.historyPath,
      `${JSON.stringify({ at: '2026-12-21T00:00:00.000Z', fromModelId: OLD, toModelId: NEW, role: 'table', state: 'intent' })}\n`,
    );
    await runDailyModelDiscovery(world.deps);
    expect(scratch.readOverrides().entries.map((e) => e.modelId)).toContain(NEW);
    expect(states()).toContain('table:done');
    expect(world.roles[0].modelId).toBe(NEW);
  });

  it('appends table done when overrides already written', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    const kept = scratch.readHistory().filter((h) => !(h.role === 'table' && h.state === 'done'));
    writeFileSync(scratch.historyPath, kept.map((h) => JSON.stringify(h)).join('\n') + '\n');
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(states().filter((s) => s === 'table:done')).toHaveLength(1);
  });

  it('a torn history fragment does not block the switch history or recovery', async () => {
    writeFileSync(scratch.historyPath, '{"at":"partial"');
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'before-update',
    });
    await runDailyModelDiscovery(world.deps);
    world.rewriteFailPoint = null;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(world.notices).toHaveLength(1);
  });
});

describe('runDailyModelDiscovery safety', () => {
  it('notification failure is retried next day', async () => {
    const world = makeWorld({ executions: ['claude-sonnet-5-6'], notifyFails: true });
    await runDailyModelDiscovery(world.deps);
    expect(world.notices).toHaveLength(0);
    expect(scratch.readOverrides().entries.length).toBe(2);
    world.notifyFails = false;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(world.notices).toHaveLength(1);
  });

  it('unrelated deprecated rows are not replaced', async () => {
    const world = makeWorld({
      executions: ['claude-sonnet-5-6'],
      roles: [
        { role: 'implementer', modelId: 'claude-sonnet-5-5' },
        { role: 'planner', modelId: 'claude-opus-4-1' },
        { role: 'researcher', modelId: 'claude-haiku-4-5' },
      ],
    });
    await runDailyModelDiscovery(world.deps);
    await runDailyModelDiscovery(world.deps);
    expect(world.roles.map((r) => r.modelId)).toEqual([
      'claude-sonnet-5-6',
      'claude-opus-4-1',
      'claude-haiku-4-5',
    ]);
  });

  it('corrupt overrides file stays untouched', async () => {
    writeFileSync(scratch.overridesPath, '{ not json');
    const world = makeWorld({
      executions: ['claude-sonnet-5-6', 'claude-mythos-5-2'],
      roles: [{ role: 'implementer', modelId: 'claude-sonnet-5-5' }],
    });
    const result = await runDailyModelDiscovery(world.deps);
    expect(result.status).toBe('corrupt');
    expect(readFileSync(scratch.overridesPath, 'utf8')).toBe('{ not json');
    expect(world.roles[0].modelId).toBe('claude-sonnet-5-5');
    expect(world.notices).toHaveLength(0);
    expect(scratch.readHistory()).toEqual([]);
  });

  it('one invalid row is treated as corrupt', async () => {
    const text = JSON.stringify({ version: 1, entries: [{ modelId: 'x' }] });
    writeFileSync(scratch.overridesPath, text);
    const result = await runDailyModelDiscovery(
      makeWorld({ executions: ['claude-sonnet-5-6'] }).deps,
    );
    expect(result.status).toBe('corrupt');
    expect(readFileSync(scratch.overridesPath, 'utf8')).toBe(text);
  });

  it('empty overrides array is not corrupt', async () => {
    writeFileSync(scratch.overridesPath, JSON.stringify({ version: 1, entries: [] }));
    const result = await runDailyModelDiscovery(
      makeWorld({ executions: ['claude-sonnet-5-6'] }).deps,
    );
    expect(result.status).toBe('ok');
    expect(result.switches).toHaveLength(1);
  });

  it('keeps existing override rows when adding a switch', async () => {
    await runDailyModelDiscovery(makeWorld({ executions: ['claude-sonnet-5-6'] }).deps);
    await runDailyModelDiscovery(makeWorld({ executions: ['claude-opus-5-6'] }).deps);
    const ids = scratch.readOverrides().entries.map((e) => e.modelId);
    expect(ids).toContain('claude-sonnet-5-6');
    expect(ids).toContain('claude-opus-5-6');
  });

  it('resumes from persisted intents after the candidate left the 24h window', async () => {
    const at = '2026-12-21T07:59:00.000Z';
    for (const role of ['table', 'implementer']) {
      appendModelOverrideHistory({ fromModelId: OLD, toModelId: NEW, role, state: 'intent', at });
    }
    const world = makeWorld({ executions: [], probe: [], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(states()).toEqual([
      'table:intent',
      'implementer:intent',
      'implementer:done',
      'table:done',
    ]);
    expect(world.notices).toHaveLength(1);
    expect(scratch.readOverrides().entries.map((e) => e.modelId)).toContain(NEW);
  });

  it('resumes from a table intent alone, adding the role intents it never saved', async () => {
    appendModelOverrideHistory({
      fromModelId: OLD,
      toModelId: NEW,
      role: 'table',
      state: 'intent',
      at: '2026-12-21T07:59:00.000Z',
    });
    const world = makeWorld({ executions: [], probe: [], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    expect(states()).toEqual([
      'table:intent',
      'implementer:intent',
      'implementer:done',
      'table:done',
    ]);
    expect(world.notices).toHaveLength(1);
  });

  it('does not resume a table intent whose old row is no longer in the table', async () => {
    appendModelOverrideHistory({
      fromModelId: 'claude-sonnet-4-9',
      toModelId: 'claude-sonnet-4-10',
      role: 'table',
      state: 'intent',
      at: '2026-12-21T07:59:00.000Z',
    });
    const world = makeWorld({ executions: [], probe: [], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    expect(existsSync(scratch.overridesPath)).toBe(false);
  });

  describe('recovers from every interrupted boundary in one run', () => {
    const at = '2026-12-21T07:59:00.000Z';
    const crashes: Array<[string, (world: ReturnType<typeof makeWorld>) => Promise<void>]> = [
      [
        '(a) table intent only, no new row',
        async () =>
          appendModelOverrideHistory({
            fromModelId: OLD,
            toModelId: NEW,
            role: 'table',
            state: 'intent',
            at,
          }),
      ],
      [
        '(b) new row written, roles never listed',
        async (world) => {
          world.deps.rolesUsing = async () => {
            throw new Error('crash before listing roles');
          };
          world.executions = [NEW];
          await runDailyModelDiscovery(world.deps);
        },
      ],
      [
        '(c) role intent saved, role not rewritten',
        async (world) => {
          world.rewriteFailPoint = 'before-update';
          world.executions = [NEW];
          await runDailyModelDiscovery(world.deps);
        },
      ],
      [
        '(d) role rewritten, done lines missing',
        async (world) => {
          world.rewriteFailPoint = 'after-update';
          world.executions = [NEW];
          await runDailyModelDiscovery(world.deps);
        },
      ],
    ];
    it.each(crashes)('%s', async (_name, crash) => {
      const world = makeWorld({ executions: [], probe: [], roles: implementer() });
      const original = world.deps.rolesUsing;
      await crash(world);
      world.deps.rolesUsing = original;
      world.rewriteFailPoint = null;
      world.executions = [];
      await runDailyModelDiscovery(world.deps);
      expect(world.roles[0].modelId).toBe(NEW);
      expect(states().filter((s) => s === 'implementer:done')).toHaveLength(1);
      expect(states().filter((s) => s === 'table:done')).toHaveLength(1);
      expect(world.notices).toHaveLength(1);
      const history = states();
      await runDailyModelDiscovery(world.deps);
      expect(states()).toEqual(history);
      expect(world.notices).toHaveLength(1);
    });
  });
});

describe('runDailyModelDiscovery rewrite target', () => {
  const NEWER = 'claude-sonnet-5-7';
  const at = '2026-12-21T07:59:00.000Z';
  const intent = (to: string) =>
    appendModelOverrideHistory({
      fromModelId: OLD,
      toModelId: to,
      role: 'table',
      state: 'intent',
      at,
    });
  /** Retire rows the way a hand-edited overrides file would. */
  const deprecate = (match: (modelId: string) => boolean) => {
    const base = getEffectiveTable().rows.find((r) => r.modelId === OLD)!;
    const ids = new Set([...getEffectiveTable().rows.map((r) => r.modelId), NEW].filter(match));
    writeModelOverrides(
      [...ids].map((modelId) => ({
        ...base,
        modelId,
        aliases: [],
        cliAlias: null,
        status: 'deprecated' as const,
      })),
    );
  };
  const donePairs = () =>
    scratch
      .readHistory()
      .filter((h) => h.state === 'done')
      .map((h) => `${h.fromModelId}>${h.toModelId}:${h.role}`);

  /** 5.5→5.6 fails on the role, then 5.6→5.7 completes with no role on 5.6. */
  const strandOldSwitch = async () => {
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'before-update',
    });
    await runDailyModelDiscovery(world.deps);
    world.executions = [NEWER];
    await runDailyModelDiscovery(world.deps);
    world.rewriteFailPoint = null;
    world.executions = [];
    return world;
  };

  it('recovery after a newer switch moves the role to the latest version', async () => {
    const world = await strandOldSwitch();
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEWER);
  });

  it('rewrites to the recorded target while it is current', async () => {
    const world = makeWorld({ executions: [NEW], roles: implementer() });
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
  });

  it('falls back to the recorded target when the family has no current row', async () => {
    deprecate((id) => id.startsWith('claude-sonnet-'));
    intent(NEW);
    const world = makeWorld({ roles: implementer() });
    expect((await runDailyModelDiscovery(world.deps)).status).toBe('ok');
    expect(world.roles[0].modelId).toBe(NEW);
  });

  it('falls back to the recorded target when its id cannot be parsed', async () => {
    intent('local-model');
    const world = makeWorld({ roles: implementer() });
    expect((await runDailyModelDiscovery(world.deps)).status).toBe('ok');
    expect(world.roles[0].modelId).toBe('local-model');
  });

  it('keeps the role on the old id when it is the latest current version', async () => {
    deprecate((id) => id === NEW);
    intent(NEW);
    const world = makeWorld({ roles: implementer() });
    expect((await runDailyModelDiscovery(world.deps)).status).toBe('ok');
    expect(world.roles[0].modelId).toBe(OLD);
  });

  it('records the lost done line when the role moved past the recorded target', async () => {
    const world = await strandOldSwitch();
    world.doneAppendFails = true;
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEWER);
    expect(donePairs()).not.toContain(`${OLD}>${NEW}:table`);
    world.doneAppendFails = false;
    await runDailyModelDiscovery(world.deps);
    expect(donePairs()).toContain(`${OLD}>${NEW}:implementer`);
    expect(donePairs()).toContain(`${OLD}>${NEW}:table`);
  });

  it('records the lost done line when the role still holds the recorded target', async () => {
    const world = makeWorld({
      executions: [NEW],
      roles: implementer(),
      rewriteFailPoint: 'after-update',
    });
    await runDailyModelDiscovery(world.deps);
    const currentRoleModel = world.deps.currentRoleModel;
    world.deps.currentRoleModel = async () => {
      throw new Error('db down');
    };
    world.rewriteFailPoint = 'before-update';
    world.executions = [NEWER];
    await runDailyModelDiscovery(world.deps);
    expect(world.roles[0].modelId).toBe(NEW);
    world.deps.currentRoleModel = currentRoleModel;
    world.rewriteFailPoint = null;
    world.executions = [];
    await runDailyModelDiscovery(world.deps);
    expect(donePairs()).toContain(`${OLD}>${NEW}:implementer`);
    expect(world.roles[0].modelId).toBe(NEWER);
  });
});
