import { describe, expect, test } from 'bun:test';
import {
  ASSISTANT_CAPABILITIES,
  assertCapabilityAllowed,
  getCapability,
  isCapabilityId,
  UnknownCapabilityError,
  ConfirmationRequiredError,
} from './capabilities';

describe('the registry', () => {
  test('declares at least what ラピ can do today', () => {
    expect(isCapabilityId('task.draft')).toBe(true);
    expect(isCapabilityId('task.create')).toBe(true);
  });

  // Task 1604: the status answer and the two proposals ラピ prepares for a
  // person to confirm. All three are reads; the act is the screen's.
  test('declares the supervision reads as reads', () => {
    for (const id of ['task.status', 'question.reply-draft', 'task.operate-draft']) {
      expect(isCapabilityId(id)).toBe(true);
      expect(ASSISTANT_CAPABILITIES.find((c) => c.id === id)).toMatchObject({
        writes: false,
        requiresConfirmation: false,
        undo: 'nothing-to-undo',
      });
    }
  });

  test('has no duplicate ids', () => {
    const ids = ASSISTANT_CAPABILITIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('ids are dotted lower-case, so they stay usable as log keys', () => {
    for (const capability of ASSISTANT_CAPABILITIES) {
      expect(capability.id).toMatch(/^[a-z]+(\.[a-z-]+)+$/);
    }
  });

  // The invariant the registry exists for. A later capability that changes
  // data cannot be added without someone having to confirm it, because this
  // fails the moment one is.
  test('nothing that writes may run unconfirmed', () => {
    const unguarded = ASSISTANT_CAPABILITIES.filter((c) => c.writes && !c.requiresConfirmation);
    expect(unguarded.map((c) => c.id)).toEqual([]);
  });

  // An unreversible write is allowed to exist, but never silently: it has to
  // say so, so the UI can warn and the roadmap can see what is outstanding.
  test('every capability states what undoing it takes', () => {
    for (const capability of ASSISTANT_CAPABILITIES) {
      expect([
        'nothing-to-undo',
        'delete-what-was-made',
        'restore-from-trash',
        'restore-previous-values',
        'stop-what-was-started',
        'not-yet-possible',
      ]).toContain(capability.undo);
    }
  });

  // #1119 stage 6: changing state, one declared entry each, confirmed and
  // reversible — the roadmap's condition for widening the surface at all.
  test('declares the stage-6 capabilities, each confirmed and reversible', () => {
    const byId = new Map(ASSISTANT_CAPABILITIES.map((c) => [c.id as string, c]));
    expect(byId.get('task.update-draft')).toMatchObject({ writes: false });
    expect(byId.get('task.update')).toMatchObject({
      writes: true,
      requiresConfirmation: true,
      undo: 'restore-previous-values',
    });
    expect(byId.get('autorun.start')).toMatchObject({
      writes: true,
      requiresConfirmation: true,
      undo: 'stop-what-was-started',
    });
  });

  test('a read-only capability has nothing to undo', () => {
    for (const capability of ASSISTANT_CAPABILITIES.filter((c) => !c.writes)) {
      expect(capability.undo).toBe('nothing-to-undo');
    }
  });
});

// Deleting is the first capability whose mistake is not undone by deleting
// something — it is undone by the trash, and it may only exist because the
// trash does.
describe('deleting', () => {
  test('is declared, and says the trash is what undoes it', () => {
    const remove = getCapability('task.delete');
    expect(remove.writes).toBe(true);
    expect(remove.requiresConfirmation).toBe(true);
    expect(remove.undo).toBe('restore-from-trash');
  });

  test('cannot run unconfirmed', () => {
    expect(() => assertCapabilityAllowed('task.delete', { confirmed: false })).toThrow(
      ConfirmationRequiredError,
    );
  });
});

describe('getCapability', () => {
  test('returns the declaration', () => {
    expect(getCapability('task.draft').writes).toBe(false);
    expect(getCapability('task.create').writes).toBe(true);
  });

  test('refuses an id nobody declared', () => {
    // @ts-expect-error — the point is the runtime guard, not the type
    expect(() => getCapability('theme.delete')).toThrow(UnknownCapabilityError);
  });
});

describe('assertCapabilityAllowed', () => {
  test('lets a read-only capability through without confirmation', () => {
    expect(() => assertCapabilityAllowed('task.draft', { confirmed: false })).not.toThrow();
  });

  test('refuses a writing capability that was not confirmed', () => {
    expect(() => assertCapabilityAllowed('task.create', { confirmed: false })).toThrow(
      ConfirmationRequiredError,
    );
  });

  test('lets a writing capability through once it is confirmed', () => {
    expect(() => assertCapabilityAllowed('task.create', { confirmed: true })).not.toThrow();
  });

  test('refuses an undeclared capability whatever the confirmation says', () => {
    // @ts-expect-error — runtime guard again
    expect(() => assertCapabilityAllowed('theme.delete', { confirmed: true })).toThrow(
      UnknownCapabilityError,
    );
  });
});

describe('note capabilities', () => {
  test('ノートの下書きは読み取り、保存は確定が必要', () => {
    expect(isCapabilityId('note.draft')).toBe(true);
    const byId = new Map(ASSISTANT_CAPABILITIES.map((c) => [c.id as string, c]));
    expect(byId.get('note.draft')).toMatchObject({
      writes: false,
      requiresConfirmation: false,
      undo: 'nothing-to-undo',
    });
    expect(byId.get('note.save')).toMatchObject({
      writes: true,
      requiresConfirmation: true,
      undo: 'delete-what-was-made',
    });
  });
});
