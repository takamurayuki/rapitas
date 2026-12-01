'use client';
/**
 * useHomeLabels
 *
 * Loads the labels for the home label filter and keeps the selected label
 * inside the current theme/category scope. Not responsible for drawing them.
 */
import { useEffect, useMemo, useState } from 'react';
import type { Label, Theme } from '@/types';
import { API_BASE_URL } from '@/utils/api';

interface UseHomeLabelsParams {
  themes: Theme[];
  themeFilter: number | null;
  categoryFilter: number | null;
  labelFilter: number | null;
  setLabelFilter: (labelId: number | null) => void;
}

/**
 * Labels shown in the label filter row.
 *
 * @param params - Current scope and label selection. / 現在の絞り込み範囲と選択中ラベル
 * @returns The labels of the active category, or all of them without a scope. / 表示するラベル
 */
export function useHomeLabels({
  themes,
  themeFilter,
  categoryFilter,
  labelFilter,
  setLabelFilter,
}: UseHomeLabelsParams): Label[] {
  // Labels for the label filter row (fetched once; the filter panel scopes
  // them to the selected theme/category).
  const [labels, setLabels] = useState<Label[]>([]);
  useEffect(() => {
    fetch(`${API_BASE_URL}/labels`)
      .then((res) => (res.ok ? res.json() : []))
      .then((data: Label[]) => setLabels(Array.isArray(data) ? data : []))
      .catch(() => setLabels([]));
  }, []);

  // Labels shown in the filter row: labels are category-scoped (2026-07
  // migration), so resolve the active category — directly, or via the
  // selected theme. Empty → the row is hidden.
  const filterLabels = useMemo(() => {
    const scopeCategoryId =
      themeFilter !== null
        ? (themes.find((t) => t.id === themeFilter)?.categoryId ?? null)
        : categoryFilter;
    if (scopeCategoryId === null) return labels;
    return labels.filter((l) => l.categoryId === scopeCategoryId);
  }, [labels, themeFilter, categoryFilter, themes]);

  // A label filter pointing outside the current scope would silently hide
  // every task — clear it when the theme/category scope changes.
  useEffect(() => {
    if (labelFilter !== null && !filterLabels.some((l) => l.id === labelFilter)) {
      setLabelFilter(null);
    }
  }, [filterLabels, labelFilter, setLabelFilter]);

  return filterLabels;
}
