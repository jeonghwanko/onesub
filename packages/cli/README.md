# @onesub/cli

Scaffolds a ready-to-run [onesub](https://github.com/jeonghwanko/onesub) server project.

```bash
npx @onesub/cli init my-onesub-server
cd my-onesub-server
cp .env.example .env
npm install
npm run dev
```

Or full stack (Postgres + server) in one command:

```bash
docker compose up
```

For local integration and lifecycle testing without Apple/Google credentials, start the fully mocked
development server:

```bash
npx @onesub/cli dev --port 4100
```

It listens on port 4100 by default, enables Apple and Google mock providers, and prints the mock
receipt scenarios, webhook URLs, and development admin secret at startup. Never use this mode for a
production deployment.

## What it generates

| File | Purpose |
|------|---------|
| `server.ts` | Express app with `createOneSubMiddleware()` wired up |
| `.env.example` | Apple / Google / Postgres / admin placeholders |
| `docker-compose.yml` | Postgres + server, schema auto-initialized from `@onesub/server/sql/schema.sql` |
| `package.json`, `tsconfig.json`, `.gitignore`, `README.md` | Standard project shell |

That's it. No prompts, no interactive questionnaire — same scaffold every time, tweak it yourself afterward.

## Commands

```
onesub init [directory]   Scaffold into <directory> (default: .)
onesub dev [--port N]     Start a fully mocked local server (default port: 4100)
onesub qa --help          Android Billing Lab commands and setup
onesub --help             Show help
```

## Android Billing Lab

For an existing QA app, verify a local Google service account without touching a device:

```sh
npx @onesub/cli qa play --package org.example.app.qa --key /private/play.json --check
```

With a registered license tester, replace `--check` with `--license-tester` to configure grants,
build, install and pair. Keep the key outside your project. Never approve a real payment method.

Build a separate debug app without adding billing code to your game. Start with the bundled mock profile.

```sh
npx @onesub/cli qa init lab
cd lab
npx @onesub/cli qa doctor
npx @onesub/cli qa build
npx @onesub/cli qa install
npx @onesub/cli qa start
npx @onesub/cli qa report
```

Install JDK 17 or 21, Gradle 8.11.1 and Android SDK 36 first. See the
[Billing Lab playbook](https://github.com/jeonghwanko/onesub/blob/master/docs/ANDROID-BILLING-LAB.md)
for environment variables, profiles and QA server requirements. Use a dedicated license tester
and test card for Play. Ordinary payment methods can charge real money.

MIT.
