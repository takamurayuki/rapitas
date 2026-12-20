/**
 * scan-imports type declarations
 *
 * Types for the two scan-imports.cjs functions the backend imports statically.
 * The script's other exports are deliberately not declared here.
 */

/** List the module specifiers a source file depends on, in source order. */
export function extractImports(src: string): {
  spec: string;
  kind: 'static' | 'type' | 'dynamic';
}[];

/** Resolve a specifier to a package-relative file, or null when it names none. */
export function resolveSpecifier(
  fromFile: string,
  rawSpec: string,
  files: Set<string>,
  aliases: { prefix: string; targets: string[] }[],
): string | null;
