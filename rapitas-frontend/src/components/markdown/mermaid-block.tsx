'use client';

/**
 * mermaid-block
 *
 * Renders a ```mermaid code fence from agent/user markdown as an inline SVG
 * diagram: mermaid is dynamically imported on first render (bundle stays lean),
 * runs with securityLevel 'strict' (untrusted input), follows the app's
 * dark/light theme, and falls back to the raw source with a subdued error line
 * when the diagram fails to parse — a broken fence must never crash the page.
 */

import { memo, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useDarkMode } from '@/hooks/ui/useDarkMode';
import { sanitizeMermaidSvg } from '@/utils/mermaid-svg';

// mermaid.render requires a document-unique element id per invocation.
let mermaidSeq = 0;

// Minimal structural view of the mermaid module (what this component calls) —
// avoids an `import()` type annotation, which our lint config forbids.
interface MermaidModule {
  default: {
    initialize: (config: {
      startOnLoad: boolean;
      securityLevel: 'strict';
      theme: 'dark' | 'neutral';
      [diagramType: string]: unknown;
    }) => void;
    render: (id: string, source: string) => Promise<{ svg: string }>;
  };
}

// Shared import promise: several diagrams on one page must load mermaid once
// (avoids duplicate work and keeps concurrent dynamic imports deterministic).
let mermaidModulePromise: Promise<MermaidModule> | null = null;
const loadMermaid = (): Promise<MermaidModule> => (mermaidModulePromise ??= import('mermaid'));

/**
 * Keep diagrams INSIDE the panel (no horizontal scrollbar) while staying
 * readable.
 *
 * mermaid fits a diagram by scaling the whole SVG uniformly, so at a fixed
 * container width the apparent text size is (intrinsic font / intrinsic
 * width) x container width. Raising the font cannot help — it widens the
 * nodes too. The only lever is making the diagram NARROWER, which is what
 * these do: labels wrap sooner, and the gaps between nodes and ranks shrink.
 * A narrower diagram is scaled down less, so its text lands larger.
 *
 * flowchart-only: these keys are defined for the flowchart renderer (which
 * swimlanes also uses). Other diagram types keep mermaid's defaults.
 */
const FLOWCHART_FIT_CONFIG = {
  useMaxWidth: true,
  wrappingWidth: 140,
  nodeSpacing: 30,
  rankSpacing: 38,
  padding: 6,
} as const;

interface MermaidBlockProps {
  /** Mermaid diagram source (code-fence body). / フェンス内のMermaidソース */
  source: string;
}

/**
 * Async mermaid diagram renderer with theme awareness and error fallback.
 *
 * @param source - Mermaid source to render. / 描画するMermaidソース
 * @returns Centered SVG container, or the raw source on failure. / SVGコンテナ（失敗時は原文）
 */
function MermaidBlockImpl({ source }: MermaidBlockProps) {
  const t = useTranslations('common');
  const { isDarkMode } = useDarkMode();
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  // Re-renders on theme change so the diagram palette follows the app theme.
  useEffect(() => {
    let cancelled = false;
    const id = `mermaid-md-${++mermaidSeq}`;
    (async () => {
      try {
        const { default: mermaid } = await loadMermaid();
        // NOTE: strict security — the markdown source is agent/user generated.
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDarkMode ? 'dark' : 'neutral',
          flowchart: FLOWCHART_FIT_CONFIG,
        });
        const rendered = await mermaid.render(id, source);
        if (!cancelled) {
          setSvg(sanitizeMermaidSvg(rendered.svg));
          setFailed(false);
        }
      } catch {
        // Mermaid can leave a temp element in the DOM on parse failure.
        document.getElementById(`d${id}`)?.remove();
        if (!cancelled) {
          setFailed(true);
          setSvg(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, isDarkMode]);

  if (failed) {
    // Fall back to the familiar code-block look so the content stays readable.
    return (
      <div className="my-3">
        <pre className="!my-0 p-3 rounded-lg border border-zinc-200 bg-zinc-100 text-zinc-800 text-xs overflow-x-auto dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100">
          <code>{source}</code>
        </pre>
        <p className="mt-1 text-[11px] text-zinc-400 dark:text-zinc-500">
          {t('mermaidRenderError')}
        </p>
      </div>
    );
  }

  return (
    // NOTE: a BLOCK container, not flex. overflow-x-auto shows no scrollbar
    // while the diagram fits (the normal case now) and stays a safety net for
    // diagram types that ignore useMaxWidth — `flex justify-center` would put
    // an overflowing left edge out of reach instead of scrolling to it.
    <div className="my-4 overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900/60 p-3">
      {svg ? (
        <div
          // NOTE: mermaid sizes each label box with `p { margin: 0 }` and a 1.5
          // line height. Text styles around the diagram (markdown densities,
          // prose) set `!important` rules on every `p`, which pushed labels below
          // their box and cut them off, so these must out-rank them.
          className="w-full [&_svg]:mx-auto [&_svg]:block [&_svg]:h-auto [&_foreignObject_p]:!m-0 [&_foreignObject_p]:!leading-[1.5]"
          // NOTE: mermaid SVG (securityLevel 'strict') re-sanitized with DOMPurify
          // in sanitizeMermaidSvg; the only way to mount its output.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div
          role="status"
          aria-label={t('mermaidRendering')}
          className="h-16 w-full max-w-sm animate-pulse rounded bg-zinc-100 dark:bg-zinc-800"
        />
      )}
    </div>
  );
}

// NOTE: The 3s workflow-file poll re-fetches the whole document; when content
// is byte-identical (the common case) useWorkflowFiles reuses the previous
// object reference, but without memo here this component would still
// re-render on every parent re-render and re-run mermaid.render for no
// reason. `source`/`isDarkMode` are primitives, so the default shallow
// comparison is exactly right.
export const MermaidBlock = memo(MermaidBlockImpl);

interface HastNodeLike {
  type?: string;
  tagName?: string;
  properties?: { className?: unknown };
  children?: HastNodeLike[];
  value?: string;
}

/**
 * Extracts the mermaid source when a `<pre>` hast node wraps a mermaid fence.
 * Structural typing keeps us off the transitive `hast` type package.
 *
 * @param node - The `node` prop react-markdown passes to a `pre` override. / preオーバーライドのhastノード
 * @returns The fence body, or null for non-mermaid blocks. / Mermaidソース（該当しなければnull）
 */
export function extractMermaidSource(node: unknown): string | null {
  const pre = node as HastNodeLike | null | undefined;
  const code = pre?.children?.find((child) => child.tagName === 'code');
  if (!code) return null;
  const rawClass = code.properties?.className;
  const classes = Array.isArray(rawClass)
    ? rawClass.filter((c): c is string => typeof c === 'string')
    : typeof rawClass === 'string'
      ? [rawClass]
      : [];
  if (!classes.includes('language-mermaid')) return null;
  return (code.children ?? [])
    .map((child) => (child.type === 'text' && typeof child.value === 'string' ? child.value : ''))
    .join('')
    .replace(/\n$/, '');
}
