'use client';
// useWorkflowViewerSettings

import { useState, useEffect } from 'react';
import type { WorkflowRoleConfig } from '@/types';
import { API_BASE_URL } from '@/utils/api';

/**
 * Load the role configuration and the auto complexity analysis setting once.
 *
 * @returns Roles and the setting; defaults remain on any failure / 役割と設定
 */
export function useWorkflowViewerSettings() {
  const [roles, setRoles] = useState<WorkflowRoleConfig[]>([]);
  const [autoComplexityAnalysis, setAutoComplexityAnalysis] = useState(false);

  // Fetch role configuration
  useEffect(() => {
    const fetchRoles = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/workflow-roles`);
        if (res.ok) {
          setRoles(await res.json());
        }
      } catch {
        // ignore
      }
    };
    fetchRoles();
  }, []);

  // Fetch auto-complexity analysis settings
  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/settings`);
        if (res.ok) {
          const data = await res.json();
          setAutoComplexityAnalysis(data.autoComplexityAnalysis ?? false);
        }
      } catch {
        // ignore
      }
    };
    fetchSettings();
  }, []);

  return { roles, autoComplexityAnalysis };
}
