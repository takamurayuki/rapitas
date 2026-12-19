/**
 * result-doc-tabs.test
 *
 * Pins the document tabs split out of result-phase: only generated docs get a
 * tab, the active tab falls back to the last one, and selecting switches it.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react';
import type { GenerateResult } from '../../_types/types';
import { ResultDocTabs, useDocTabs } from '../result-doc-tabs';

const t = (key: string) => key;
const result: GenerateResult = {
  tech_rationale: '',
  score: 50,
  requirements: '# req',
  design: '   ',
  claude_md: '# guide',
};

describe('useDocTabs', () => {
  it('keeps only non-blank documents and labels the guide with the agent file', () => {
    const { result: r } = renderHook(() => useDocTabs(result, t, 'CLAUDE.md', 'CLAUDE.md'));
    expect(r.current.tabs.map((x) => x.kind)).toEqual(['requirements', 'claude_md']);
    expect(r.current.tabs[1].label).toBe('CLAUDE.md');
  });

  it('returns no tabs and no active tab for a null result', () => {
    const { result: r } = renderHook(() => useDocTabs(null, t, 'CLAUDE.md', 'CLAUDE.md'));
    expect(r.current.tabs).toEqual([]);
    expect(r.current.active).toBeUndefined();
  });

  it('switches the active tab', () => {
    const { result: r } = renderHook(() => useDocTabs(result, t, 'CLAUDE.md', 'CLAUDE.md'));
    expect(r.current.active?.kind).toBe('requirements');
    act(() => r.current.setActiveKind('claude_md'));
    expect(r.current.active?.kind).toBe('claude_md');
  });
});

describe('ResultDocTabs', () => {
  it('renders the active file name and body and reports selection', () => {
    const tabs = [
      {
        kind: 'requirements' as const,
        label: 'Req',
        filename: 'docs/requirements.md',
        content: 'A',
      },
      { kind: 'claude_md' as const, label: 'Guide', filename: 'CLAUDE.md', content: 'B' },
    ];
    const onSelect = vi.fn();
    render(<ResultDocTabs tabs={tabs} active={tabs[0]} onSelect={onSelect} />);
    expect(screen.getByText('docs/requirements.md')).toBeTruthy();
    fireEvent.click(screen.getByText('Guide'));
    expect(onSelect).toHaveBeenCalledWith('claude_md');
  });
});
