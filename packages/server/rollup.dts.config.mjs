import { dts } from 'rollup-plugin-dts';

/**
 * Bundles the `.d.ts` files emitted by `tsc` into one CommonJS declaration file
 * for hosts that `require()` the package.
 *
 * `dist/index.d.ts` is an ES module declaration, so TypeScript projects that
 * compile to CommonJS under `module: node16` reject it (TS1479). The same goes
 * for anything it imports from the ESM-only `@onesub/shared`, so those types
 * are inlined here, as tsup.config.ts does for the code.
 */
export default {
  input: 'dist/index.d.ts',
  output: { file: 'dist/index.d.cts', format: 'es' },
  external: (id) => !id.startsWith('.') && !id.startsWith('/') && id !== '@onesub/shared',
  plugins: [dts({ includeExternal: ['@onesub/shared'] })],
};
