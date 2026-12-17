# Android Billing Lab

Use the public `@onesub/cli` package to build a temporary QA app without changing the host game.
No signing key, product registration, production tenant or cloud service is needed for mock mode.
The APK contains a debug-only UI and a profile fingerprint. Your computer holds the catalog and
does the verification. A successful test here does not certify your game's inventory or release binary.

## Quick start with a Play service account

Use the CLI version that lists `qa play` in `qa --help`. In a private directory, give the
CLI the QA application ID from Play Console and the absolute path to a local Google service
account JSON file. The same key may cover several apps. Never paste its contents into chat,
put it inside a project or give it to the APK. You can also set `GOOGLE_APPLICATION_CREDENTIALS`
and `ONESUB_QA_PLAY_PACKAGE` instead of repeating the two options.

```sh
npx @onesub/cli qa play --package org.example.app.qa --key /private/play.json --check
npx @onesub/cli qa play --package org.example.app.qa --key /private/play.json --license-tester
```

The first command needs Node and network access only. It checks active products, base plans,
refund read access and any existing Play profile. It cannot check the selected Play account,
payment method or regional eligibility. Use a principal limited to the QA package with catalog
and order read access. This command never creates, activates or refunds a product.

The second command uses the Android prerequisites below. Run it only after registering a license
tester. For each one-time item enter e.g. `consumable 150`, `durable 4` or `skip`. Google
does not define your game's reward. A single active subscription plan is picked automatically.
The CLI saves only the public catalog and grants. Without either flag it stops after setup.
With `--license-tester` it selects one authorized USB device or uses `ANDROID_SERIAL`,
builds and installs if absent, opens Billing Lab and starts pairing. Existing apps are never
uninstalled. The service key stays on the PC. The short-lived token is held in memory.

**Play response 4 (item unavailable).** A price in the app does not prove checkout eligibility.
Verify the tester, package ID, product status, region and base plan. On a multi-account device
Google can use the account that downloaded the app or the first account for a USB installation.
Use a dedicated device or a separately signed internal test build installed with the tester account.
The bundled build command produces a debug APK only. Never remove other accounts or enable production
products to work around this error. See [Google Play testing](https://developer.android.com/google/play/billing/test).

## First mock run and Android prerequisites

Use Node 20.10+ and npm, JDK 17 or 21, Gradle 8.11.1, Android SDK platform 36, Build Tools
36.0.0 and platform-tools. Set `JAVA_HOME`, `GRADLE_HOME` (the distribution root) and
`ANDROID_HOME`. Use a dedicated Android 8+ device with USB debugging authorized on a trusted PC.
Choose the exact serial from `adb devices` in `ANDROID_SERIAL`. Do not use an untrusted APK or USB host.

```sh
npx @onesub/cli qa init lab
cd lab
npx @onesub/cli qa doctor
npx @onesub/cli qa build
npx @onesub/cli qa install
npx @onesub/cli qa start
```

Use `qa build --offline` with a populated Gradle cache. Build uses a clean temporary directory and
the bundled template. Keep the generated APK private. Installation refuses to replace any package.
If another copy exists, stop and use a fresh test device or explicitly manage the old QA app yourself.
A profile change requires a new build. Use a different QA ID when changing a saved catalog.

Open **OneSub Billing Lab**, enter the terminal's one-use code within five minutes and keep the
terminal private. The session permits five attempts and lasts 55 minutes. Press Ctrl+C to disconnect.
Restart the app and the command to pair again. The bridge binds PC loopback and reserves ADB reverse
TCP 38741 without rebinding an existing mapping. On interruption, inspect `adb reverse --list`
and remove only this mapping if still owned. Check no lab process remains before removing an empty
stale session.lock directory. Use a trusted device only. The USB transport uses loopback HTTP.

## Profile

Edit the generated billing-qa.json before building. Only three fields are accepted.

- `applicationId` must be a dedicated lowercase Android application ID ending in `.qa`.
- `mode` is `mock`, `play` or `server`. Use a disposable package for each integration.
- `products` takes 1–20 unique entries keyed by `id` (lowercase letter followed by up to 39
  lowercase letters, digits, periods or underscores). For `consumable` and `non_consumable`,
  set a positive integer `amount` up to 1000000. For `subscription`, use `basePlan` in place of
  amount. Use one base plan without offers. Multiple quantities, partial refunds and upgrades
  are outside this lab. Use simple purchases without offer selection.

Mock mode simulates a wallet per product. Buy two consumables, revoke one, restore and confirm
one grant remains. Buy a durable twice and check it grants once. A simulated subscription lasts
five minutes. Sync after expiry. Use `npx @onesub/cli qa report` for JSON counts, balances and recent
events. Local state under `~/.onesub/billing-lab/<applicationId>/<mode>/` is single-user and
stores hashes, never raw receipts. Keep this folder private. Retain it across reinstallations.
Deleting it loses consumed purchase history and changes the ownership identifier.

## Google Play

Use a separate QA app and dedicated QA products in Play Console. Check the
[Google testing guide](https://developer.android.com/google/play/billing/test) for license
testing and sideloading. Pick the package registered for this test, matching SKU types,
an eligible region, an eligible tester and a test card. Leave the production catalog unchanged.
For both play and server modes set `ONESUB_QA_PLAY_PACKAGE` independently from the trusted
Play Console entry before running any command. Never populate it from a downloaded profile.
The CLI rejects mismatches before build, installation or network access.

**Real charges are possible.** The flag is an operator confirmation. It cannot identify the account
selected in Play. Cancel unless the correct license tester, test purchase notice and test card are
visible. The verifier can reject a real purchase only after checkout. Never automate confirmation.

For `play`, provide a short-lived Android Publisher OAuth access token in `ONESUB_QA_PLAY_TOKEN`
from a principal restricted to the QA app, with purchase and voided-order read access.
Keep credentials out of profiles, command arguments, screenshots, APKs and version control.
Rebuild and install the selected profile, then run `npx @onesub/cli qa start --license-tester`.
Replace an expired token and restart the bridge. Google is queried directly from the PC.
The local ledger requires test evidence, owner, SKU and purchase state before granting. Android
consumes or acknowledges only after persistence. Pending, canceled or rejected transactions do
not grant. Retry restore after a connection failure. Restore reads the ledger for consumed items
and rechecks owned purchases with Play. Renewals update expiry on restore.

For a refund, use only a verified QA order in Play Console and revoke access. Sync once Google
reports the void. The lab reads up to 20 pages of 100 voids in Google's default window on start,
before checkout and on sync. An older renewal void alone cannot cancel a still-valid subscription.
The lab never issues a refund. This is an on-demand diagnostic, not a durable notification worker.
[Voided purchases API](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.voidedpurchases/list)

## Server adapter

For `server`, set `ONESUB_QA_URL` to your trusted HTTPS base ending in `/qa/v1/play/` or
`_qa/v1/play/` and `ONESUB_QA_SESSION` to a short-lived QA user bearer. Never use admin keys.
Start with `--license-tester`. The server owns balances and refund reconciliation.
The following adapter must be deployed separately. These are host application endpoints,
not built-in OneSub Core routes. The client never calls the normal purchase endpoint.

| Request relative to QA base | Required data |
| --- | --- |
| POST session with empty JSON object | sandbox true and stable customer (16–64 letters, digits, underscores or hyphens) |
| GET economy | same sandbox and customer, wallet, balances or assets object, optional adFree boolean |
| POST test with platform google, productId and receipt | same sandbox and customer, matching productId, recorded true, revoked false, no pending flag |

The adapter must authenticate a dedicated tester, validate Play test status, package, owner,
quantity, plan and SKU with authoritative store data, enforce its own rewards and persist an
idempotent grant before replying. Use an isolated OneSub tenant and ledger. Do not trust the
client amount or expose production access. On server profiles report queries the QA wallet.
Do not share account identifiers, bearer tokens or purchase tokens in reports.

## Release checklist

Record package, mode, build fingerprint, date and redacted results for price lookup, test
approval, decline, pending approval, duplicate delivery, interrupted connection, restart,
restore, expiry and revocation. Separate mock evidence from device evidence. Repeat the
critical paths in the actual game before enabling sales.
