/**
 * CLI Tools registry tests
 *
 * Pins registry entries whose version must match another part of rapitas.
 */
import { describe, expect, test } from 'bun:test';
import { CLI_TOOLS } from './types';
import { GITLEAKS_VERSION } from '../../../services/agents/verification/ci-only-checks/gitleaks-check';

describe('CLI_TOOLS', () => {
  test('ids are unique', () => {
    const ids = CLI_TOOLS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // The self-check refuses any other gitleaks version (gitleaks-check.ts), so an
  // install or update from this list that drifts from CI would leave the check unrun.
  test('gitleaks installs and restores the version the self-check requires', () => {
    const tool = CLI_TOOLS.find((t) => t.id === 'gitleaks');
    expect(tool).toBeDefined();
    expect(tool!.checkCommand).toBe('where gitleaks');
    expect(tool!.installCommand).toContain(`--version ${GITLEAKS_VERSION}`);
    expect(tool!.updateCommand).toContain(`--version ${GITLEAKS_VERSION}`);
    expect(tool!.installCommand).toContain('Gitleaks.Gitleaks');
  });
});
