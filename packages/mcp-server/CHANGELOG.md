# @onesub/mcp-server

## 0.5.2

### Patch Changes

- 2e56ddd: Point the package homepage to https://onesub.oddbout.com/.
- Updated dependencies [b2a7255]
- Updated dependencies [2e56ddd]
  - @onesub/shared@0.18.0
  - @onesub/providers@0.5.1

## 0.5.1

### Patch Changes

- 61a72c1: Require zod ^4.6.5.

## 0.5.0

### Minor Changes

- d3da1dc: `onesub_manage_product` deletes only with `confirm: true`. Failed tool calls return `isError: true`. The store-writing tools carry MCP `destructiveHint` / `openWorldHint` annotations. `price` must be a positive integer in the smallest unit. `onesub_setup` / `onesub_add_paywall` generate code for the current SDK package name (`@jeonghwanko/onesub-sdk`), pass the required `userId` prop, and give the server a durable Postgres store.

### Patch Changes

- Updated dependencies [d3da1dc]
- Updated dependencies [d3da1dc]
- Updated dependencies [d3da1dc]
  - @onesub/providers@0.5.0
  - @onesub/shared@0.17.0

## 0.4.18

### Patch Changes

- e3923dc: Fix Google subscription creation to use the supported proration enum and explicit activation, preserving created product IDs and activation errors when setup is incomplete. Configure Apple subscription plan availability and UPFRONT pricing for the selected billing period. Report partial catalog setup rather than claiming every platform is configured.
- Updated dependencies [e3923dc]
  - @onesub/providers@0.4.4

## 0.4.17

### Patch Changes

- a2e1a16: Update @modelcontextprotocol/sdk to ^1.30.0 and zod to ^4.6.2

## 0.4.16

### Patch Changes

- 25f4257: Point each package's `homepage` at https://onesub.pryzm.gg

  npm renders `homepage` as the package's headline link, and every package pointed it at the
  GitHub repository — the same destination npm already derives from `repository`, so the two
  links were redundant and neither introduced the project. They now separate: `homepage` goes
  to the landing page, `repository` still goes to the source. No `repository`, `bugs`, or
  `files` entry changes, and nothing in the shipped code or type surface is affected.

- Updated dependencies [25f4257]
  - @onesub/providers@0.4.3
  - @onesub/shared@0.16.2

## 0.4.15

### Patch Changes

- cc69411: Tighten MCP provider compatibility. For the SDK, remove the unused Expo peer,
  compile against the real react-native-iap declarations in an isolated peer
  matrix, stop materializing host-owned React Native tooling during repository
  installs, and state the tested v15 peer range explicitly because v16 has a
  different requestPurchase contract. Keep test-only sources and compiled tests
  out of every published npm package archive, and add a release-artifact gate so
  test files, credential-like files, or missing declared entry points fail CI.
- Updated dependencies [cc69411]
  - @onesub/shared@0.16.1
  - @onesub/providers@0.4.2

## 0.4.14

### Patch Changes

- 5029299: Fix `onesub init` scaffolding a project pinned to `@onesub/server@^0.7.0`.

  A caret range on a `0.x` version admits only patches, so every scaffolded project
  installed `0.7.x` — twenty minors behind, without the log formatter, the conditional
  Google webhook mount, or the webhook authentication requirement. Nothing caught it:
  Changesets bumps workspace versions, and this is copied template content, not a
  workspace. `packages/cli/src/__tests__/templates.test.ts` now fails when the pin
  cannot install the current server version, so a server release that outruns the
  template is caught at that release.

  The template also documents that `GOOGLE_PUSH_AUDIENCE` is required in production as of
  `@onesub/server@0.27.0`, and passes `pushServiceAccountEmail` through. The
  `simulate_webhook` MCP tool description notes that the Google endpoint needs
  `pushAudience` or `allowUnauthenticatedWebhook` against a production server.

## 0.4.13

### Patch Changes

- Updated dependencies [cab70d4]
  - @onesub/shared@0.16.0

## 0.4.12

### Patch Changes

- Updated dependencies [3cff4eb]
  - @onesub/shared@0.15.1

## 0.4.11

### Patch Changes

- 8ebfdf5: Fix escaping in the generated paywall's feature list.

  `add-paywall` built the feature array by escaping `'` and nothing else, so a feature
  string containing a backslash escaped its own closing quote — breaking the generated
  component, or extending it with whatever followed. Feature names reach this from tool
  input, so the input that triggers it is not hypothetical.

  Now uses `JSON.stringify` per entry, which escapes quotes, backslashes and control
  characters correctly.

## 0.4.10

### Patch Changes

- Updated dependencies [a0ee918]
  - @onesub/shared@0.15.0

## 0.4.9

### Patch Changes

- Updated dependencies [405f6aa]
  - @onesub/shared@0.14.0

## 0.4.8

### Patch Changes

- Updated dependencies [2ff25c6]
  - @onesub/shared@0.13.0

## 0.4.7

### Patch Changes

- Updated dependencies [d41314e]
  - @onesub/shared@0.12.0

## 0.4.6

### Patch Changes

- Updated dependencies [9856a22]
  - @onesub/shared@0.11.0

## 0.4.5

### Patch Changes

- 93c78d7: `onesub_view_subscribers` now actually returns aggregate subscriber data. New optional `adminSecret` input (sent as `x-admin-secret`): when `userId` is omitted and `adminSecret` is provided, the tool calls `GET /onesub/metrics/active` and renders active-subscriber counts (total / active / grace-period / lifetime purchases, plus product & platform distributions) and a first page of `GET /onesub/admin/subscriptions` as a compact table. Without a secret, the guidance no longer falsely claims the server "does not expose" a list endpoint (or suggests querying the DB directly) — it names the gated endpoints and the `adminSecret` argument to pass. The per-user status path (`userId` given) is unchanged and still needs no secret.
- Updated dependencies [75a2396]
  - @onesub/providers@0.3.1

## 0.4.4

### Patch Changes

- Updated dependencies [91cdea6]
  - @onesub/shared@0.10.0

## 0.4.3

### Patch Changes

- 141150a: Dev-flow fixes for the simulate/setup tooling.

  - `onesub_simulate_webhook` defaults (`bundleId`, `packageName`) now match the `npx @onesub/cli dev` server config (`mock.onesub.dev`), and the CLI dev server sets `skipJwsVerification` — the documented simulate-against-dev-server flow works end-to-end again.
  - Simulate tools parse JSON error bodies, so `errorCode` highlighting and remediation hints render for non-2xx responses; Google `skippedRegions` are surfaced in `onesub_create_product` output; Apple price failures show the underlying `priceError`.
  - `onesub_setup`/`onesub_troubleshoot` no longer recommend the deprecated `expo-in-app-purchases` (the SDK uses `react-native-iap`).
  - CLI validates `--port` and rejects flag-like `init` directory names.

- Updated dependencies [141150a]
- Updated dependencies [141150a]
  - @onesub/shared@0.9.0
  - @onesub/providers@0.3.0

## 0.4.2

### Patch Changes

- Updated dependencies
  - @onesub/shared@0.8.0

## 0.4.1

### Patch Changes

- Updated dependencies
  - @onesub/shared@0.7.6

## 0.4.0

### Minor Changes

- d0e381b: feat: extract @onesub/providers + full IAP CRUD in mcp-server

  **New package — `@onesub/providers`**

  Standalone App Store Connect + Google Play API wrappers with zero external runtime dependencies (pure Node.js crypto + fetch).

  Full IAP CRUD for both platforms:

  - `createAppleSubscription` / `createGoogleSubscription`
  - `createAppleOneTimePurchase` / `createGoogleOneTimePurchase` — consumable & non-consumable
  - `updateAppleProduct` / `updateGoogleProduct` — rename via PATCH
  - `deleteAppleProduct` / `deleteGoogleProduct` — with `CANNOT_DELETE` guidance for approved Apple products
  - `listAppleProducts` / `listGoogleProducts`
  - `resolveAppleAppId` — bundle ID → numeric App Store Connect ID
  - `findApplePricePoint` — exact + nearest tier lookup

  All create functions accept `extraRegions?: RegionPrice[]` for multi-region pricing.

  **`@onesub/mcp-server` — breaking away from internal providers**

  - `onesub_create_product` now supports `productType: 'subscription' | 'consumable' | 'non_consumable'` and `extraRegions`; routes to the correct API endpoint per type
  - `onesub_list_products` now returns all IAP types (subscriptions + one-time)
  - New tool `onesub_manage_product` — update name or delete a product on Apple/Google
  - New tool `onesub_simulate_webhook` — send fake Apple/Google webhook to test lifecycle transitions without real store credentials
  - Removed internal `providers/apple-connect.ts` and `providers/google-play.ts` — replaced by `@onesub/providers`

### Patch Changes

- Updated dependencies [d0e381b]
  - @onesub/providers@0.2.0

## 0.3.14

### Patch Changes

- Updated dependencies [4cf6c6c]
  - @onesub/shared@0.7.5

## 0.3.13

### Patch Changes

- Updated dependencies [b7afee1]
  - @onesub/shared@0.7.4

## 0.3.12

### Patch Changes

- Updated dependencies [f4ef21f]
  - @onesub/shared@0.7.3

## 0.3.11

### Patch Changes

- Updated dependencies [bc1c343]
  - @onesub/shared@0.7.2

## 0.3.10

### Patch Changes

- Updated dependencies [8345e13]
  - @onesub/shared@0.7.1

## 0.3.9

### Patch Changes

- Updated dependencies [05ac535]
  - @onesub/shared@0.7.0

## 0.3.8

### Patch Changes

- Updated dependencies [10c5d0a]
  - @onesub/shared@0.6.0

## 0.3.7

### Patch Changes

- Updated dependencies [7b92dc8]
  - @onesub/shared@0.5.0

## 0.3.6

### Patch Changes

- Updated dependencies [fb1af23]
  - @onesub/shared@0.4.0

## 0.3.5

### Patch Changes

- ea361d5: MCP 도구 2개 추가 — AI 에이전트가 onesub dev 서버를 대상으로 통합 테스트 자동화 가능.

  **`onesub_simulate_purchase`**: `npx @onesub/cli dev`로 띄운 mockMode 서버에 결제 시나리오 요청 전송. `scenario: 'new' | 'revoked' | 'expired' | 'invalid' | 'network_error' | 'sandbox'`에 따라 `MOCK_*` prefix 영수증을 자동 구성. subscription은 `/onesub/validate`, consumable/non_consumable은 `/onesub/purchase/validate`로 라우팅. 응답의 HTTP 상태 + `action` + `errorCode`를 markdown으로 요약, scenario 기대값과 불일치 시 "Unexpected" 플래그.

  **`onesub_inspect_state`**: 한 userId의 subscription과 one-time 구매 상태를 서버에서 병렬로 조회해 통합 표로 반환. dev 서버가 내려가 있으면 `npx @onesub/cli dev`로 띄우라는 힌트 포함.

  AI 에이전트 활용 시나리오:

  - "이 앱의 결제 에러 핸들링이 제대로 되어 있는지 검증해줘" → simulate_purchase를 revoked/expired/invalid로 돌리고 앱 반응 확인
  - "사용자 u1의 구매 이력 보여줘" → inspect_state로 조회
  - "통합 테스트 시나리오 5개 만들어서 돌려줘" → 연쇄 호출

  MCP 도구 테스트 8 cases (fetch mocking으로 fetch 성공/실패/404/422 경로 커버).
  165 → 173 tests green.

## 0.3.4

### Patch Changes

- Updated dependencies [35b7ca1]
  - @onesub/shared@0.3.5

## 0.3.3

### Patch Changes

- Updated dependencies [63580dc]
  - @onesub/shared@0.3.4

## 0.3.2

### Patch Changes

- Updated dependencies [636ce9f]
  - @onesub/shared@0.3.3

## 0.3.1

### Patch Changes

- a62f241: OSS readiness pass: pluggable logger (`OneSubServerConfig.logger` / `setLogger`), canonical Postgres `sql/schema.sql` with runtime parity test, webhook retry semantics documented (4xx vs 5xx), per-package READMEs for npm, new `@onesub/cli` scaffolding package (`npx @onesub/cli init`), Apple Root CA G3 bundle protected by unit tests.

  No API breakage — all additions are backward compatible.

- Updated dependencies [a62f241]
  - @onesub/shared@0.3.2
