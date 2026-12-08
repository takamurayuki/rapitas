/**
 * Type declarations for reader-enablement.cjs (who may use the persistent
 * process-table reader).
 */
export function enableByDefault(): void;
export function setPersistentReaderEnabled(value: boolean | null): void;
export function isPersistentReaderEnabled(): boolean;
export function allowIdentityReader(
  impl: { spawn: unknown; execFile: unknown },
  opts?: { platform?: string },
): void;
export function isIdentityReaderEnabled(): boolean;
export function resetEnablement(): void;
