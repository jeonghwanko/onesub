/**
 * Bundle-size budget for @onesub/server.
 *
 * Uses `@size-limit/file` (raw gzipped file measurement) since this is a
 * server-side package — we don't need esbuild to re-bundle it for a
 * browser. Numbers below are aspirational ceilings; raise them only with
 * a deliberate justification.
 */
// 2026-07: raised 30/32 → 34 KB after two deliberate surface additions —
// webhookQueue wiring (queue-mode processors exported for standalone
// workers) and the full-parity OpenAPI spec (every mounted route
// documented). Measured 30.7/31.04 KB at the bump.
//
// 2026-07-26: raised 34 → 36 KB for the Apple x5c chain-verification cache
// (`providers/verified-key-cache.ts`), which stops every receipt and webhook
// re-walking the certificate chain and re-importing the leaf key.
// Measured 33.56/33.94 KB at the bump — the addition itself is +0.66 KB.
//
// The prior entry's figures had already drifted before that change: the tree
// measured 32.78/33.15 KB with the cache reverted, i.e. ~2 KB of growth
// accumulated under the 34 KB ceiling without a recorded bump. It left 0.06 KB
// of headroom, so an unrelated commit would have failed this gate. Re-measure
// and record here when the numbers move, not only when the limit is raised.
//
// 2026-07-26: 34.17/34.55 KB after the metrics aggregation split and response
// cache (`metrics-aggregate.ts`, `metrics-cache.ts`). Limit unchanged.
//
// 2026-07-27: raised 38 → 40 KB for `log-format.ts`, which renders a log call into
// one escaped string so the anti-forgery guarantee holds on every sink rather than
// only on `console`. Measured 37.45/37.78 KB — the formatter itself is +0.98 KB.
// Raised rather than left at 0.22 KB of headroom, with the call-site migration
// (104 sites, two further PRs) still to land and expected to move this again.
//
// 2026-07-26: 36.35/36.69 KB after the metrics SQL aggregation pushdown
// (`aggregateViaSql` plus the optional store methods). Limit unchanged.
//
// 2026-07-26: raised 36 → 38 KB. Measured 35.12/35.47 KB after the
// product-scoped purchase lookup, the `parseOrSend` consolidation (which cut
// ~80 lines from the route handlers but adds a shared helper), and the Google
// webhook startup warning. Cumulative growth this session: 32.78 → 35.47 KB,
// each step recorded above. Raised because 0.53 KB of headroom means the next
// unrelated commit fails this gate rather than the change that earned it.
//
// 2026-10-01: raised 40 → 45 KB (approved by the maintainer) for the hardening
// pass recorded in docs/MIGRATION.md 0.28.0: startup config validation
// (`config-check.ts`), snapshot ordering (`lifecycle.ts`, `stateAsOf`), the
// router error handler, `ProviderUnavailableError` / 503 mapping, the Redis
// non-consumable claim, and the dev-mode production guard. Measured 38.11/38.45 KB
// before, 39.28/39.75 KB after the bug-fix half, 42.84/43.25 KB at the bump.
//
// 2026-10-01: 43.97/44.44 KB after the review fixes to that pass (atomic
// ordering in every store's save, including a Redis Lua script; the Apple
// receipt decision; the Redis claim CAS). Limit unchanged; 0.56 KB of headroom
// left on CJS, so the next server addition needs a decision here.
//
// 2026-10-01: 44.17/44.66 KB after the backward-compatibility pass for existing
// hosts (separate gracePeriodExpiresAt, 0.27 save fallback for a table without
// the new columns, public validateGoogleReceipt keeping its null contract).
// Limit unchanged; 0.34 KB of headroom on CJS.
//
// 2026-10-01: 44.50/44.96 KB after the second review (refund/grace rules for
// Apple /validate, transient-vs-credential Play failures, column-fallback
// recheck), with new log messages shortened to stay under. ~0.04 KB headroom:
// the next server addition needs a decision here.
//
// 2026-10-02: raised 45 → 47 KB (approved by the maintainer) for the third
// review's payment fixes: per-transaction serialization of purchase/validate
// (a consumable was granted twice to concurrent duplicate requests), replaced
// Google tokens no longer granting access, stale-RTDN retry during a Play
// outage, and refund-time snapshots. Measured 45.05/45.40 KB at the bump;
// 45.15/45.50 KB after the fourth review's fixes.
//
// 2026-12-18: 44.2/45.5 KB after inlining `@onesub/shared` into the CJS bundle and
// loading jose with `import()`, so `require()` works on Node below 20.19 / 22.12.
// Inlining jose as well would have taken CJS to about 57 KB. Limit unchanged.
module.exports = [
  {
    name: 'esm bundle (gzipped)',
    path: 'dist/index.js',
    limit: '47 KB',
    gzip: true,
  },
  {
    name: 'cjs bundle (gzipped)',
    path: 'dist/index.cjs',
    limit: '47 KB',
    gzip: true,
  },
];
