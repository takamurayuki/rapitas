/**
 * TaskRoadmap.category.test
 *
 * Where the work goes reads as "category > theme", with a mark on a category
 * that will be created (scenes 8 and 9 of task 2325). Rendered with the real
 * Japanese messages so the whole line is checked, not the message keys.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import ja from '../../../../../../messages/ja.json';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, vals?: Record<string, unknown>) => {
    // NOTE: `roadmap` also holds the nested `materials` group, so it is not all strings.
    const text = (ja.rapiAvatar.roadmap as Record<string, unknown>)[key];
    if (typeof text !== 'string') return key;
    return text.replace(/\{(\w+)\}/g, (_m, name: string) => String(vals?.[name] ?? ''));
  },
}));
vi.mock('@/stores/note-store', () => ({
  useNoteStore: Object.assign(() => () => {}, { getState: () => ({}) }),
}));

import { TaskRoadmap } from '../TaskRoadmap';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const lineFor = async (themeChoice: unknown) => {
  const draft = {
    goal: '合格する',
    themeChoice,
    projectChoice: { kind: 'existing', id: 7, name: '自己開発' },
    questions: [],
    steps: [{ title: '過去問', description: '解く' }],
  };
  vi.stubGlobal('fetch', () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ available: true, draft }),
    } as Response),
  );
  const { container } = render(<TaskRoadmap handedOver="合格したい" />);
  return waitFor(() => {
    const line = [...container.querySelectorAll('p')].find((p) =>
      p.textContent?.startsWith('置き場所'),
    );
    expect(line).toBeTruthy();
    return line?.textContent;
  });
};

const theme = (category?: unknown) => ({
  kind: 'new',
  name: '応用情報技術者試験',
  reason: '',
  ...(category ? { category } : {}),
});

describe('where the work goes', () => {
  it('場面8 shows the existing category above the new theme', async () => {
    expect(await lineFor(theme({ kind: 'existing', id: 10, name: '試験' }))).toBe(
      '置き場所: 試験 > 応用情報技術者試験（新規）',
    );
  });

  it('場面9 marks a category that will be created', async () => {
    expect(await lineFor(theme({ kind: 'new', name: '資格', icon: 'Award' }))).toBe(
      '置き場所: 資格（新しいカテゴリ） > 応用情報技術者試験（新規）',
    );
  });

  it('shows only the theme when it has no category', async () => {
    expect(await lineFor(theme())).toBe('置き場所: 応用情報技術者試験（新規）');
  });

  it('says none when there is no theme', async () => {
    expect(await lineFor({ kind: 'none', reason: '' })).toBe('置き場所: なし');
  });
});
