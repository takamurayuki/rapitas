/**
 * Tests for workflow-icon-policy-context: the implementer is pointed at
 * ICON_POLICY.md only when the plan (or research, in lightweight mode) touches
 * lucide icons in a .tsx file.
 */
import { describe, expect, it } from 'bun:test';
import { buildIconPolicySection, touchesLucideIcons } from './workflow-icon-policy-context';

const PLAN_ICON_TSX = [
  '## 変更予定ファイル',
  '- `rapitas-frontend/src/components/task/TaskBadge.tsx` に lucide の Bug アイコンを追加',
].join('\n');

describe('touchesLucideIcons', () => {
  it('is true for lucide wording plus a .tsx path', () => {
    expect(touchesLucideIcons(PLAN_ICON_TSX)).toBe(true);
  });

  it('is true for Japanese icon wording plus a .tsx path', () => {
    expect(touchesLucideIcons('src/components/A.tsx のアイコンを差し替える')).toBe(true);
  });

  it('is false for a .tsx path without icon wording', () => {
    expect(touchesLucideIcons('src/components/A.tsx のレイアウトを直す')).toBe(false);
  });

  it('is false for icon wording with only .ts paths', () => {
    expect(touchesLucideIcons('services/icon-map.ts の lucide 対応表を更新')).toBe(false);
  });

  it('is false for empty or nullish input', () => {
    expect(touchesLucideIcons('')).toBe(false);
    expect(touchesLucideIcons(null)).toBe(false);
    expect(touchesLucideIcons(undefined)).toBe(false);
  });
});

describe('buildIconPolicySection', () => {
  it('names ICON_POLICY.md in Japanese when the plan touches lucide in a .tsx', () => {
    const out = buildIconPolicySection(PLAN_ICON_TSX, null, 'ja');
    expect(out).toContain('ICON_POLICY.md');
    expect(out).toContain('を読み');
  });

  it('names ICON_POLICY.md in English', () => {
    const out = buildIconPolicySection(PLAN_ICON_TSX, null, 'en');
    expect(out).toContain('ICON_POLICY.md');
    expect(out).toContain('Read');
  });

  it('falls back to research when there is no plan (lightweight mode)', () => {
    expect(buildIconPolicySection(null, PLAN_ICON_TSX, 'ja')).toContain('ICON_POLICY.md');
  });

  it('falls back to research when the plan is an empty string', () => {
    expect(buildIconPolicySection('', PLAN_ICON_TSX, 'ja')).toContain('ICON_POLICY.md');
  });

  it('prefers the plan over research', () => {
    expect(buildIconPolicySection('src/A.tsx のレイアウト', PLAN_ICON_TSX, 'ja')).toBe('');
  });

  it('returns empty when nothing touches icons', () => {
    expect(buildIconPolicySection('src/A.tsx のレイアウト', null, 'ja')).toBe('');
    expect(buildIconPolicySection(null, null, 'ja')).toBe('');
  });

  it('returns empty instead of throwing on a non-string input', () => {
    expect(buildIconPolicySection(123 as unknown as string, null, 'ja')).toBe('');
  });
});
