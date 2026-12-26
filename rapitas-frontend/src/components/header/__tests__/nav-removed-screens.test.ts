/**
 * header/__tests__/nav-removed-screens.test.ts
 *
 * Checks that the side navigation tree no longer links to removed screens, at
 * any depth.
 */

import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useHeaderNavItems } from '../useHeaderNavItems';
import type { NavItem } from '../types';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

const collectHrefs = (items: NavItem[]): string[] =>
  items.flatMap((item) => [item.href, ...collectHrefs(item.children ?? [])]);

describe('useHeaderNavItems removed screens', () => {
  it('no nav item points to /agents/pareto', () => {
    const { result } = renderHook(() =>
      useHeaderNavItems(
        () => undefined,
        () => null,
      ),
    );
    const hrefs = collectHrefs(result.current);

    // Guards against passing on an empty or shallow walk.
    expect(hrefs).toContain('/agents/growth');
    expect(hrefs).toContain('/agents/failure-lineage');
    expect(hrefs).not.toContain('/agents/pareto');
  });
});
