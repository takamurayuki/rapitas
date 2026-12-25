/**
 * header/useHeaderNavItems.ts
 *
 * The side navigation tree of the main Header: labels, routes and glyphs.
 * Rendering and expand state are not handled here.
 */

import {
  Home,
  Tags,
  SwatchBook,
  LayoutList,
  LayoutDashboard,
  Folders,
  FolderGit2,
  ScrollText,
  Mountain,
  BarChart3,
  GanttChartSquare,
  FileText,
  FileCog,
  Calendar,
  CalendarRange,
  CalendarClock,
  Clock,
  Bot,
  UserCog,
  Archive,
  GitPullRequest,
  CircleDot,
  GitMerge,
  Code,
  MessageSquare,
  Bug,
  Inbox,
  NotebookTabs,
  Beaker,
  Sprout,
  Sunrise,
  Library,
  Search,
  Workflow,
  ChartNoAxesCombined,
  ChartScatter,
  GitGraph,
  ScanSearch,
  Stamp,
  Grid3x3,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { type NavItem } from './types';
import { type UseHeaderReturn } from './useHeader';
import { GithubMarkIcon } from '@/components/icons/github-mark-icon';

/**
 * Builds the side navigation tree with translated labels.
 *
 * @param getShortcutLabel - Shortcut label lookup / ショートカット表示の取得関数
 * @param ideasIcon - Glyph for the ideas link; passed in because the icon policy
 *   allows the Lightbulb import only in header.tsx / アイデア項目のアイコン
 * @returns Top-level nav items / トップレベルのナビ項目
 */
export function useHeaderNavItems(
  getShortcutLabel: UseHeaderReturn['getShortcutLabel'],
  ideasIcon: NavItem['icon'],
): NavItem[] {
  const t = useTranslations('nav');
  const tTask = useTranslations('task');

  return [
    // Goals come first: the product's axis is carrying a person's goal through
    // its milestones; the task list is how the work for them gets done.
    { href: '/goals', label: t('goals'), icon: Mountain },
    {
      href: '/',
      label: t('taskList'),
      icon: Home,
      shortcut: getShortcutLabel('home'),
      children: [
        { href: '/gantt', label: tTask('ganttView.title'), icon: GanttChartSquare },
        {
          href: '#',
          label: t('category'),
          icon: LayoutList,
          children: [
            {
              href: '/categories',
              label: t('categoryList'),
              icon: Folders,
            },
            { href: '/themes', label: t('themeList'), icon: SwatchBook },
            { href: '/labels', label: t('labelList'), icon: Tags },
          ],
        },
      ],
    },
    {
      href: '#',
      label: t('backlog'),
      icon: Inbox,
      children: [
        { href: '/ideas', label: t('ideas'), icon: ideasIcon },
        { href: '/concerns', label: t('concerns'), icon: Bug },
        { href: '/hypotheses', label: t('hypotheses'), icon: Beaker },
        { href: '/backlog/settings', label: t('settings'), icon: CalendarClock },
      ],
    },
    {
      href: '/dashboard',
      label: t('dashboard'),
      icon: LayoutDashboard,
      shortcut: getShortcutLabel('dashboard'),
    },
    {
      href: '/notes',
      label: t('notes'),
      icon: NotebookTabs,
    },
    {
      href: '#',
      label: t('habitsAchievements'),
      icon: CalendarRange,
      children: [
        {
          href: '/calendar',
          label: t('calendar'),
          icon: Calendar,
          shortcut: getShortcutLabel('calendar'),
        },
        {
          href: '/habits/daily-schedule',
          label: t('dailySchedule'),
          icon: Clock,
        },
        { href: '/reports', label: t('weeklyReport'), icon: FileText },
      ],
    },
    {
      href: '#',
      label: t('development'),
      icon: Code,
      children: [
        {
          href: '#',
          label: 'GitHub',
          icon: GithubMarkIcon,
          children: [
            { href: '/github', label: t('devDashboard'), icon: FolderGit2 },
            {
              href: '/github/pull-requests',
              label: 'Pull Requests',
              icon: GitPullRequest,
            },
            { href: '/github/issues', label: 'Issues', icon: CircleDot },
            { href: '/github/actions', label: 'CI/CD', icon: GitMerge },
          ],
        },
        { href: '/logs', label: t('logAnalysis'), icon: ScrollText },
        {
          href: '#',
          label: t('agent'),
          icon: Bot,
          children: [
            // NOTE: UserCog, not Settings — the gear glyph is owned by 設定
            // (ICON_POLICY: one glyph, one meaning app-wide).
            { href: '/agents', label: t('agentManagement'), icon: UserCog },
            {
              href: '/agents/execution-dashboard',
              label: t('executionDashboard'),
              icon: Workflow,
            },
            { href: '/agents/metrics', label: t('metrics'), icon: BarChart3 },
            // NOTE: Sunrise = 自律活動デイリーレポート (ICON_POLICY §3) — the
            // same glyph is reused on the /agents/daily-report page (same
            // concept). /agents/growth is owned by the growth ledger below.
            {
              href: '/agents/daily-report',
              label: t('growthReport'),
              icon: Sunrise,
            },
            {
              href: '/agents/memory',
              label: t('memoryVisualization'),
              icon: Sprout,
            },
            {
              href: '/agents/growth',
              label: t('growthLedger'),
              icon: ChartNoAxesCombined,
            },
            // NOTE: ChartScatter = 効率フロンティア (ICON_POLICY glyphs-a-f) — the
            // same glyph is reused on the /agents/pareto page (same concept).
            {
              href: '/agents/pareto',
              label: t('paretoFrontier'),
              icon: ChartScatter,
            },
            // NOTE: GitGraph = 失敗の系譜図 (ICON_POLICY glyphs-g-m).
            {
              href: '/agents/failure-lineage',
              label: t('failureLineage'),
              icon: GitGraph,
            },
            // NOTE: ScanSearch = 検出漏れ兆候の学習・レビュー (ICON_POLICY §3).
            {
              href: '/agents/miss-signatures',
              label: t('missSignatures'),
              icon: ScanSearch,
            },
            // NOTE: Stamp = 監督の合格, Grid3x3 = 試験の失敗の相関 (the same glyph
            // heads the heatmap on that page).
            { href: '/agents/supervision', label: t('supervisionAcceptance'), icon: Stamp },
            {
              href: '/agents/test-correlation',
              label: t('testFailureCorrelation'),
              icon: Grid3x3,
            },
            {
              href: '#',
              label: t('knowledgeBase'),
              icon: Library,
              children: [
                {
                  href: '/knowledge',
                  label: t('knowledgeBrowser'),
                  icon: Search,
                },
                {
                  href: '/knowledge/contradictions',
                  label: t('contradictions'),
                  icon: NotebookTabs,
                },
                {
                  href: '/knowledge/admin',
                  label: t('memoryAdmin'),
                  // NOTE: Archive, not Settings — the page administers the KB's
                  // validation/forgetting (archival) lifecycle, and the gear
                  // glyph is owned by 設定.
                  icon: Archive,
                },
              ],
            },
          ],
        },
        {
          href: '/system-prompts',
          label: t('promptManagement'),
          icon: MessageSquare,
        },
        {
          href: '/spec-generator',
          label: t('claudeGeneration'),
          icon: FileCog,
        },
        // NOTE: The CLI tools entry went with the /settings/cli-tools page; CLI
        // tools is a section of the settings modal (side-nav footer gear).
      ],
    },
    // NOTE: No settings item here: settings are a modal opened from the gear in
    // the side-nav footer, so a second entry in this list was redundant.
  ];
}
