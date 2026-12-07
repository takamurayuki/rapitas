'use client';
/**
 * WorkflowMarkdownBody
 *
 * Renders a workflow file's markdown. When it holds verify.md's scenario
 * table, that section is shown under a clearer title as a criterion ×
 * scenario grid (ScenarioGrid); everything else goes through MarkdownView
 * unchanged. Does not build the table of contents.
 */
import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { MarkdownView } from '../markdown/MarkdownView';
import ScenarioGrid from './ScenarioGrid';
import { splitScenarioSection } from './scenario-table';

interface WorkflowMarkdownBodyProps {
  content: string;
  /** Optional H2 id resolver, shared with the in-file table of contents. */
  getHeadingId?: (text: string) => string;
  /** Optional scroll margin so headings clear the sticky table of contents. */
  headingScrollMarginTop?: number;
}

/**
 * Render markdown, swapping verify.md's scenario table for the grid.
 *
 * @param content - Markdown to render. / 表示する Markdown
 * @param getHeadingId - Optional H2 id resolver. / H2 の id 解決（任意）
 * @param headingScrollMarginTop - Optional scroll margin. / 見出しのスクロール余白（任意）
 */
export default function WorkflowMarkdownBody({
  content,
  getHeadingId,
  headingScrollMarginTop,
}: WorkflowMarkdownBodyProps) {
  const t = useTranslations('workflow');
  const section = useMemo(() => splitScenarioSection(content), [content]);
  const view = (md: string) => (
    <MarkdownView
      content={md}
      getHeadingId={getHeadingId}
      headingScrollMarginTop={headingScrollMarginTop}
    />
  );

  if (!section) return view(content);

  // NOTE: verify.md keeps the heading 「場面の表」 (verify-round.ts parses it);
  // only the shown title changes, because the name did not say what it was.
  const head = [
    section.before,
    `## ${t('scenarioTable.title')}`,
    '',
    t('scenarioTable.lead'),
    section.intro ? `\n${section.intro}` : '',
  ].join('\n');
  return (
    <>
      {view(head)}
      <ScenarioGrid rows={section.rows} tableMarkdown={section.tableMarkdown} />
      {section.after.trim() && view(section.after)}
    </>
  );
}
