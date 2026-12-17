/**
 * Loads `jose` on first use instead of importing it at the top of a module.
 *
 * jose is ESM-only, and the CJS bundle turns a static import into `require()`,
 * which Node below 20.19 / 22.12 refuses for ES modules (ERR_REQUIRE_ESM).
 * `import()` works from CommonJS on every supported version. Use
 * `import type` for jose types; a static value import brings the failure back.
 */
export function loadJose(): Promise<typeof import('jose')> {
  return import('jose');
}
