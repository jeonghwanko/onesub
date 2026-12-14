# OneSub hosted API

[OneSub](https://onesub.oddbout.com/) provides a read-only gateway for authorized backends.
Use `https://onesub.oddbout.com/api` as the base URL. Open [the API overview](https://onesub.oddbout.com/api/)
in a browser. The base URL itself redirects to the overview.

| GET path relative to the base | Access | Purpose |
|---|---|---|
| `/health` | Public | Service liveness only |
| `/onesub/status?userId=…` | Server Bearer token | Subscription status |
| `/onesub/purchase/status?userId=…` | Server Bearer token | Purchase history |

```bash
curl --fail --silent --show-error https://onesub.oddbout.com/api/health
```

For status lookups, send `Authorization: Bearer <server-token>` from a trusted backend.
Authenticate your caller and derive the authorized user and app on the server. URL-encode the
user ID. Never put a gateway credential in an app, browser, URL, public issue or log. A shared
gateway token does not enforce ownership for your app. See [security](SECURITY.md).

Existing calls to the same three paths without the `/api` prefix continue to work. Both forms
share authentication and rate limits. An unauthenticated status request returns 401.
Treat 429 and upstream failures as inconclusive. Do not revoke purchases based on a failed lookup.

For receipt validation, checkout, webhooks, admin and metrics, use your own [deployment](DEPLOYMENT.md)
and the [server contract](../packages/server/README.md). Keep the SDK pointed at your own
authenticated integration. The hosted prefix does not change the server package routes.

[Developer resources](https://onesub.oddbout.com/docs/) · [Request setup](https://onesub.oddbout.com/setup/)
