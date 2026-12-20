'use client';
// wizard-ui

import React from 'react';

/** Surface of a panel on the page body: hairline border, no shadow (ui-design-language §8). */
export const SURFACE =
  'rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-indigo-dark-900';

/** Secondary text. */
export const MUTED = 'text-zinc-600 dark:text-zinc-400';

/** Full-height page body behind every wizard screen. */
export const PAGE = 'min-h-[calc(100vh-4rem-1px)] bg-background';

const SELECTED = 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/10';
const IDLE =
  'border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-indigo-dark-900 dark:hover:border-zinc-700';

/**
 * Border and background of a selectable surface.
 *
 * @param selected - whether it is chosen / 選択中か
 * @returns class string / クラス文字列
 */
export const selectableClass = (selected: boolean) => (selected ? SELECTED : IDLE);

/**
 * Classes of a small choice button (agent, category, quick answer). Callers add size.
 *
 * @param selected - whether it is chosen / 選択中か
 * @returns class string / クラス文字列
 */
export const chipClass = (selected: boolean) =>
  `cursor-pointer rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
    selected
      ? `${SELECTED} font-semibold text-indigo-700 dark:text-indigo-300`
      : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'
  }`;

interface OptionCardProps {
  selected?: boolean;
  onClick: () => void;
  className?: string;
  children: React.ReactNode;
}

/**
 * Clickable option card shared by the selection screens.
 *
 * @param props - OptionCardProps / OptionCardProps参照
 */
export function OptionCard({
  selected = false,
  onClick,
  className = '',
  children,
}: OptionCardProps) {
  return (
    <div
      data-selected={selected}
      className={`flex cursor-pointer select-none items-center gap-3 rounded-lg border px-4 py-3.5 transition-colors ${selectableClass(selected)} ${className}`}
      onClick={onClick}
    >
      {children}
    </div>
  );
}

/**
 * Check box (multi-select) or radio (single-select) indicator of an OptionCard.
 *
 * @param shape - 'square' for multi-select, 'circle' for single / 形
 * @param selected - whether it is filled / 選択中か
 * @param children - mark drawn when selected / 選択時の印
 */
export function SelectMark({
  shape,
  selected,
  children,
}: {
  shape: 'square' | 'circle';
  selected: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`flex h-5 w-5 shrink-0 items-center justify-center border ${
        shape === 'circle' ? 'rounded-full' : 'rounded'
      } ${selected ? 'border-indigo-600 bg-indigo-600' : 'border-zinc-400 dark:border-zinc-600'}`}
    >
      {selected && children}
    </div>
  );
}
