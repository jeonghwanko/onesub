# OneSub Documentation

Use this page to find the canonical document for a task. The root [`README.md`](../README.md) is the
product overview and quick start; package directories contain package-specific API and setup notes.

## Operate and Deploy

Use [Android Billing Lab](ANDROID-BILLING-LAB.md) to test a separate Android catalog,
restore purchases and check refund behavior before wiring the game.

The [official site](https://onesub.oddbout.com/) includes [developer links](https://onesub.oddbout.com/docs/)
and [setup requests](https://onesub.oddbout.com/setup/). See the [hosted API guide](HOSTED-API.md)
for the read-only gateway. The deployment guides below cover self-hosting.

| Document | Use it for |
|---|---|
| [`POSTGRES.md`](POSTGRES.md) | PostgreSQL schema, indexing, initialization, and read replicas |
| [`TENANCY.md`](TENANCY.md) | Independent app credentials, data isolation and cutover |
| [`DEPLOYMENT.md`](DEPLOYMENT.md) | Production topologies, Redis/BullMQ, webhooks, secrets, shutdown, and recovery |
| [`CONFIGURATION.md`](CONFIGURATION.md) | Server, middleware, SDK, multi-app, and environment-variable options |
| [`SECURITY.md`](SECURITY.md) | Trust boundaries, credential handling, webhook verification, and vulnerability reporting |
| [`RECEIPT-ERRORS.md`](RECEIPT-ERRORS.md) | Mapping structured receipt-validation errors to causes and fixes |
| [`../packages/dashboard/README.md`](../packages/dashboard/README.md) | Dashboard Docker deployment, configuration, authentication, and pages |
| [`../bench/README.md`](../bench/README.md) | Status and webhook load tests |

## Understand and Upgrade

| Document | Use it for |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Package dependencies, server flow, stores, lifecycle state, and hooks |
| [`MIGRATION.md`](MIGRATION.md) | Version-specific upgrade notes and breaking changes |
| [`MIGRATE-FROM-REVENUECAT.md`](MIGRATE-FROM-REVENUECAT.md) | Moving an existing app and data from RevenueCat |
| [`UNITY-PRO.md`](UNITY-PRO.md) | Public Unity Core versus private Unity Pro responsibilities |
| [`UNITY-INTEGRATION.md`](UNITY-INTEGRATION.md) | Install and integrate Unity Core, purchases, restore, events, and entitlements |
| [`GODOT-INTEGRATION.md`](GODOT-INTEGRATION.md) | Integrate the Godot addon with an existing billing plugin, restore, and entitlements |
| [`REPOSITORY-ONBOARDING-PLAYBOOK.md`](REPOSITORY-ONBOARDING-PLAYBOOK.md) | Intake form, access scope, local setup, and handoff for a shared app repository (Korean) |
| [`INTEGRATION-PLAYBOOK.md`](INTEGRATION-PLAYBOOK.md) | Multi-app rollout checklist (Korean) and [OneSub preflight skill](../skills/onesub-preflight/SKILL.md) for offline checks and local mock purchases |
| [`AI-WORKFLOW.md`](AI-WORKFLOW.md) | Copy-ready Codex/Claude prompts, local simulation, and store-product safety |
| [`LOCAL-DEVELOPMENT.md`](LOCAL-DEVELOPMENT.md) | Clean clone, baseline checks, mock server, dashboard, and Unity setup |
| [`TESTING.md`](TESTING.md) | Vitest, mock receipts, MCP lifecycle tests, real E2E, dashboard, and Unity checks |

## Integrate a Package

| Package | Documentation |
|---|---|
| Server | [`../packages/server/README.md`](../packages/server/README.md) |
| React Native SDK | [`../packages/sdk/README.md`](../packages/sdk/README.md) |
| App Store/Google Play providers | [`../packages/providers/README.md`](../packages/providers/README.md) |
| MCP server | [`../packages/mcp-server/README.md`](../packages/mcp-server/README.md) |
| CLI | [`../packages/cli/README.md`](../packages/cli/README.md) |
| Dashboard | [`../packages/dashboard/README.md`](../packages/dashboard/README.md) |
| Unity Core | [`../packages/unity/README.md`](../packages/unity/README.md) |
| Unity platform services | [`../packages/unity-platform-services/README.md`](../packages/unity-platform-services/README.md) |
| Godot addon | [`../packages/godot/README.md`](../packages/godot/README.md) |

## Contribute or Use an Agent

- [`../CONTRIBUTING.md`](../CONTRIBUTING.md): contributor workflow, validation, and releases.
- [`../AGENTS.md`](../AGENTS.md): canonical repository instructions for Codex and Claude — build traps,
  a file-level source map, per-task routing, contract checklists, and what CI gates on.
- [`../SKILL.md`](../SKILL.md): portable context for an agent integrating OneSub into another project.
- [`AI-WORKFLOW.md`](AI-WORKFLOW.md): prompts for repository work and application integration.
