# OneSub website

[onesub.oddbout.com](https://onesub.oddbout.com/) serves a bilingual landing page.
The website has no build step or npm dependencies. Open [index.html](index.html) for a local preview.
English is the default. Use `?lang=ko` or the language button for Korean.
The [share image](og.png) is a 1200 × 630 rendering of the English hero.

## Verify and deploy

Run from the repository root with Node.js 22.13+.

```bash
node --test site/routes.test.mjs
npm run docs:check
```

Deploy [routes.mjs](routes.mjs), [index.html](index.html) and [og.png](og.png) together.
The hosted gateway loads the files at startup. A Git push does not deploy this site.
Call `serveSite(req, res, fail)` after HTTPS, host and body checks, before the existing GET
allowlist, authentication and rate limiter. Return immediately when it returns true.
For false, check the resulting request path against the existing allowlist before proxying.
Do not mount the directory as a static file server. The helper serves only the page and preview.
It generates the content security policy from the inline script and style. Keep one of each.

Stage the new files on an isolated listener. Check both languages, the links to the docs and
setup sections, and the [hosted API](../docs/HOSTED-API.md) with and without its prefix.
Compare authorized results for a synthetic user. Verify unauthenticated status access stays
denied. Switch the gateway to the tested files and repeat the checks over HTTPS.
If any check fails, restore the previous gateway and assets together and verify legacy reads.

Keep API claims aligned with the hosted allowlist. Check self-hosted features against the
[server reference](../packages/server/README.md) before publishing copy.
