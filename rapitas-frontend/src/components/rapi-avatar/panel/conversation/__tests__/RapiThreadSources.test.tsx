/**
 * RapiThreadSources.test
 *
 * A reply about a linked page carries its notes and sources in the Markdown
 * the backend writes (page-reply). This checks they reach the screen.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));
vi.mock('../../../intake', () => ({
  TaskWatch: () => null,
  TaskIntake: () => null,
  TaskAsk: () => null,
  TaskConsult: () => null,
  TaskTidy: () => null,
  TaskRoadmap: () => null,
}));
vi.mock('../../../intake/change', () => ({ TaskChange: () => null }));

import { RapiThread } from '../RapiThread';

// The fixed shape written by rapitas-backend/services/ai/page-reading/page-reply.ts.
const REPLY = [
  '> 読めませんでした: http://127.0.0.1/ — 理由: 内部アドレスのURLは取得できません',
  '> 元のページではなく紹介記事からのまとめです。元のページの本文は読めませんでした: https://x.example/1',
  '回答の本文',
  '---',
  '**読んだページ**',
  '- [記事の題名](https://example.com/a)',
  '**紹介記事の出典(元のページではなく紹介記事からのまとめ)**',
  '- [紹介の題名](https://intro.example/x)',
].join('\n\n');

describe('page sources', () => {
  it('shows the source titles as links to their URLs, with the notes', async () => {
    render(
      <RapiThread
        sending={false}
        rethinkAsPlan={() => {}}
        messages={[{ id: 1, clientId: 'c1', role: 'assistant', text: REPLY, inHistory: true }]}
      />,
    );
    // MarkdownView is loaded on demand (next/dynamic); a cold transform can take a while.
    const link = await screen.findByRole('link', { name: '記事の題名' }, { timeout: 10_000 });
    expect(link.getAttribute('href')).toBe('https://example.com/a');
    expect(screen.getByRole('link', { name: '紹介の題名' }).getAttribute('href')).toBe(
      'https://intro.example/x',
    );
    expect(document.body.textContent).toContain('内部アドレスのURLは取得できません');
    expect(document.body.textContent).toContain('元のページではなく紹介記事からのまとめです。');
  });
});
