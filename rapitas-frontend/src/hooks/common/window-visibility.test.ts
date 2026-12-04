import { VISIBILITY_COMMAND, VISIBILITY_EVENT, toHidden } from './window-visibility';

describe('window-visibility', () => {
  it('uses the event and command names the desktop side defines', () => {
    expect(VISIBILITY_EVENT).toBe('app://visibility');
    expect(VISIBILITY_COMMAND).toBe('get_window_visibility');
  });

  it('returns the hidden flag of a payload addressed to this window', () => {
    expect(toHidden({ label: 'main', hidden: true }, 'main')).toBe(true);
    expect(toHidden({ label: 'main', hidden: false }, 'main')).toBe(false);
    expect(toHidden({ label: 'rapi-float', hidden: true }, 'rapi-float')).toBe(true);
  });

  it("ignores another window's payload", () => {
    expect(toHidden({ label: 'main', hidden: true }, 'rapi-float')).toBeNull();
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'hidden'],
    ['a boolean', true],
    ['no label', { hidden: true }],
    ['no hidden', { label: 'main' }],
    ['a non-boolean hidden', { label: 'main', hidden: 'true' }],
  ])('rejects %s', (_name, payload) => {
    expect(toHidden(payload, 'main')).toBeNull();
  });
});
