# OneSub website

[onesub.oddbout.com](https://onesub.oddbout.com/) serves a bilingual landing page.
The website has no build step or npm dependencies. Open [index.html](index.html) for a local preview.
English is the default. Use `?lang=ko` or the language button for Korean.
The [share image](og.png) is a 1200 × 630 rendering of the English hero.

## Find the hosted gateway

The gateway runs outside this repository and loads the site at startup. A Git push
does not deploy it. The public domain points to Cloudflare. For SSH access, start
with the private operator notes in `~/.onesub/site-deploy.md` (PowerShell
`$HOME\.onesub\site-deploy.md`). If missing, ask the operator for the current
connection details and verified host key. Keep addresses, login names, key paths,
service configuration and credentials out of Git, issues and deployment logs.

## Prepare a release

Run from the repository root with Node.js 22.13+ in a clean checkout of the
approved commit. Confirm the SHA before packaging. The archive retains a
top-level `site/` directory.

```bash
git status --short
git rev-parse HEAD
node --test site/routes.test.mjs
npm run docs:check
git archive --format=tar --output=../onesub-site.tar HEAD site/routes.mjs site/index.html site/integration.html site/og.png
```

Deploy [routes.mjs](routes.mjs), [index.html](index.html), [integration.html](integration.html)
and [og.png](og.png) together. Check GET and HEAD to `/integration` and make sure
`/integration/` redirects to the canonical path. The integration page has no JavaScript or web form.
Nothing on the home page links to it. Share it only in outreach emails: its only contact path is a
reply to that email.

## Deploy and recover

1. Use the private notes to verify the host, running gateway and active route module.
   Record the current release and check the public site and API before switching.
2. Transfer the archive to a temporary directory and compare its SHA-256 on both ends.
   Extract the four files together into a fresh release directory. Preserve the
   previous directory and back up the gateway entry point.
3. Point a copy of the gateway at the new route module. Test it on an isolated
   loopback listener with the usual host, HTTPS and authentication checks.
   Run the checklist below. Stop here if staging fails.
4. Change only the route module path in the production entry point. Replace it
   atomically and restart only the gateway. Poll for readiness for up to 15 seconds
   before running the checklist against the origin and again over public HTTPS.
5. If the new release fails, restore the saved entry point with its previous assets,
   restart the gateway and verify the previous site and API. If restarts are
   rate-limited, inspect service logs and follow the private recovery notes before retrying.

### Verification checklist

| Request | Expected result |
|---|---|
| GET `/`, `/?lang=ko`, `/og.png` | 200, English and Korean home pages and the preview image |
| GET `/docs/`, `/setup/` | 302 to `/#docs` and `/#setup` respectively |
| GET and HEAD `/integration` | 200, page-specific CSP, empty HEAD body |
| GET `/integration/` | 302 to `/integration` |
| GET `/health` and `/api/health` | 200 |
| Both [hosted status endpoints](../docs/HOSTED-API.md), with and without `/api` | 401 without credentials, matching 200 responses for the same authorized synthetic user |

Compare the origin HTML byte for byte with the release. Cloudflare can insert an
analytics script into public HTML. Account only for a verified insertion when
comparing public responses. Investigate other differences.

## Gateway integration

Call `serveSite(req, res, fail)` after HTTPS, host and body checks, before the existing GET
allowlist, authentication and rate limiter. Return immediately when it returns true.
For false, check the resulting request path against the existing allowlist before proxying.
Do not mount the directory as a static file server. The helper serves only the two pages and preview.
It generates content security policies from each page’s inline style and, on the home page, its inline script.

Keep API claims aligned with the hosted allowlist. Check self-hosted features against the
[server reference](../packages/server/README.md) before publishing copy.
