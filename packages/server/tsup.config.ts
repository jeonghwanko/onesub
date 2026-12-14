import { defineConfig } from 'tsup';

/**
 * Dual ESM + CJS build for @onesub/server.
 *
 * Why both:
 *   - ESM (.js) for new Node 20+ projects using `"type": "module"`
 *   - CJS (.cjs) for the long tail of Express apps still on `require()`
 *
 * The TypeScript compiler emits ESM (handled by `tsc` separately for
 * `.d.ts`s). tsup produces both `.js` and `.cjs` from the same source set.
 *
 * `external` lists every peer / optional peer so they're not bundled — the
 * user installs them once at the top level.
 */
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  outDir: 'dist',
  // Type declarations are emitted by `tsc` (npm run build:types) — tsup's
  // .d.ts emission is faster but doesn't honor project-references.
  dts: false,
  sourcemap: true,
  clean: false,
  splitting: false,
  treeshake: true,
  // Compact emitted code while retaining function names and source maps for diagnostics.
  minifyWhitespace: true,
  target: 'node20',
  external: [
    '@onesub/shared',
    'express',
    'jose',
    'zod',
    // Optional peers — never bundled
    'pg',
    'ioredis',
    'bullmq',
    '@opentelemetry/api',
  ],
});
