# The API worker (remote mode)

This is the reference for the API worker at `apps/api/` — the heart of the backend. Every read and write in the system goes through it: the CLI (`apps/cli/`) is a pure HTTP client talking to `RELEASES_API_URL` (default `https://api.releases.sh`), the web frontend and MCP server are clients too, and the internal workers (MCP, webhooks, cron) bind directly to the same D1 database. There is no local-SQLite path anymore; "remote mode" — everything served from Cloudflare — is the only mode.

It's the longest doc in this directory because the worker owns a lot. Jump to what you need:

- **Who can call what** → [Auth model](#auth-model) (all the credential lanes: root key, scoped `relk_` tokens, user `relu_` keys, sessions, OAuth JWTs) and [Role provisioning](#role-provisioning-admin--curator).
- **Traffic protection** → [Rate limiting](#rate-limiting) and the [auth brute-force limiter](#auth-endpoint-brute-force-limiter-apiauth).
- **Schema changes** → [Migrations](#migrations).
- **When and how sources get fetched** → [Sessions + cron](#sessions--cron), [SourceActor](#sourceactor--per-source-fetch-scheduling-1776) / [OrgActor](#orgactor--per-org-scrapeagent-drain-1777), and [Feed change detection + retier](#feed-change-detection--retier).
- **Why a source's display URL differs from what we fetch** → [Display URL vs. fetch routing](#display-url-vs-fetch-routing).

## Auth model

GET endpoints are public (no auth required). Write operations (POST/PATCH/DELETE) require a Bearer token. The `publicReadAuthMiddleware` in `apps/api/src/middleware/auth.ts` handles this split. Admin-only routes (sessions, `admin/*`, `workflows/*`) require auth for all methods. The `GET /v1/orgs/:slug/playbook` endpoint is also admin-only (inline `authMiddleware` on the handler) since playbook content is internal.

### Scoped API tokens

Alongside the single static `RELEASES_API_KEY` (now treated as implicit **root** —
all scopes, break-glass), the API worker accepts **DB-backed scoped tokens** in
the `Authorization: Bearer relk_<lookupId>_<secret>` form. Each token (`api_tokens`
table) carries a JSON set of scopes (`read` ⊂ `write` ⊂ `admin`), can be revoked
(`active=0`) or expired (`expires_at`), records `last_used_at`, and is attributed
to a principal (`principal_type`: `internal | agent | user`, plus optional
`principal_id`). Only the `SHA-256` hash of the secret is stored; the public
`lookup_id` is the indexed handle. Validation lives in
`apps/api/src/middleware/token-store.ts` (constant-time, uniform-failure) and
`middleware/auth.ts` (scope enforcement: writes need `write`, admin routes need
`admin`). Manage via admin-gated `/v1/tokens` (mint/list/revoke/patch); mint with
`scripts/mint-token.ts`. Kill switch: `API_TOKENS_DISABLED=true` falls back to the
static key only. See `docs/superpowers/specs/2026-05-20-scoped-api-tokens-design.md`.

**User API keys (`relu_`).** Logged-in users own metered, rate-limited API keys
issued by the Better Auth `@better-auth/api-key` plugin (the `apikey` table),
distinct from the `relk_` machine lane. The auth middleware routes `relu_` →
`auth.api.verifyApiKey` (per-key rate-limit + `remaining`, deferred via
`waitUntil`); the scope ladder is encoded as cumulative actions on one `api`
permission resource, so route guards are unchanged. Gated by the
`user-api-keys-enabled` flag; rate-limit exhaustion → HTTP 429. Verification is
memoized per request so a single request meters exactly once.

User keys are capped at a **read-only ceiling** (`USER_API_KEY_MAX_SCOPE = "read"`
in `apps/api/src/auth/api-key-scope.ts`), enforced at both layers: the mint
route refuses any scope above the ceiling (a missing scope defaults to read;
write/admin → 400, via `isWithinUserKeyCeiling`), and the auth resolver clamps
every verified `relu_` key's scopes to the ceiling before route guards see them
(`clampUserKeyScopes`) — so write is unreachable for the user lane even if a
write-permissioned `relu_` key were granted out-of-band. The `relk_` machine lane
and static root key are unaffected and still use the full `read ⊂ write ⊂ admin`
ladder.

**Browser login (`releases login`, device authorization).** Users mint a `relu_`
key without copy-pasting a token via the OAuth 2.0 Device Authorization Grant
(RFC 8628). Better Auth's `deviceAuthorization()` + `bearer()` plugins are always
registered in `apps/api/src/auth/instance.ts` (and, since login issues through
the user-key route, `user-api-keys-enabled` must also be on). Flow: the CLI POSTs
`/api/auth/device/code` (client id `releases-cli`; a fail-closed `validateClient`
allow-list rejects any other id), the user approves at the web `/device` page,
and the CLI polls `/api/auth/device/token` until it gets a **session access
token**. That token rides as `Authorization: Bearer` — `bearer()` is what makes
`requireSession` honor it — to the _same_ `POST /v1/api-keys` route the web panel
uses, which injects the owner and mints a read-only `relu_` key (the ceiling
above applies). The CLI then signs the session out (`POST /api/auth/sign-out`
with the same Bearer); only the durable `relu_` key is stored.

The device session is a full account session for as long as it lives (the
device plugin stores the request's `scope` but doesn't enforce it), so the CLI
never keeps one. The `scope` names the **purpose** instead —
`DEVICE_AUTH_PURPOSES` in `@buildinternet/releases-core/api-token`: `login`,
`keys`, `publish-tokens`; `onDeviceAuthRequest` refuses anything else, and an
absent scope (older CLIs) is allowed. The `/device/approve` page reads it back
(`GET /api/auth/device`, owner-only) and says what's being approved. Account
commands (`releases keys`, `releases publish-token`) each run their own one-shot
approval, use the session for that command, and sign out. `releases auth
logout` revokes its key with the key itself via `DELETE /v1/tokens/me` (a
`relu_` key may end only itself), so it needs no session. Scoped CLI tokens
through the OAuth provider are the follow-up.

> **`verificationUri` must be an absolute URL on the WEB origin**
> (`${WEB_BASE_URL}/device`), never a relative `/device`. The approval page is
> served by the Next.js frontend (releases.sh), not the API worker — Better Auth's
> `buildVerificationUris` resolves a _relative_ value against the API `baseURL`,
> yielding `https://api.releases.sh/device`, which 404s (#1450). The
> `.releases.sh`-scoped session cookie rides across the `api.` ↔ apex subdomains,
> so only the page needed to live on the web origin. The same rule applies to any
> Better Auth redirect/verification target that points at a web page.

### Publish tokens (owner-scoped, #2373)

A verified domain owner can mint a token that publishes to **one** of their
sources without admin help, for the `publish-changelog` GitHub Action. It is an
ordinary `relk_` row in `api_tokens` with `principal_type = 'user'`,
`principal_id = <userId>`, `scopes = ["publish"]`, and `source_id` set
(`ON DELETE CASCADE`). `publish` (`PUBLISH_SCOPE` in
`@buildinternet/releases-core/api-token`) is **not** on the ladder: it ranks 0 in
`scopeSatisfies`, so it never satisfies read, write, or admin, and the admin mint
route rejects it.

- **Mint / list / revoke:** `POST|GET /v1/me/publish-tokens`,
  `DELETE /v1/me/publish-tokens/:id` (`routes/me-publish-tokens.ts`). **Session
  only** (`requireSessionOnlyWithFlag`), one lane per request: the web cookie
  session, or (when `Authorization` is present) a Better Auth session token as
  Bearer, from the one-shot device approval `releases publish-token` runs for
  that command (#2388). On the Bearer lane the cookie is dropped before the lookup, and a
  `rel?_` key/token or a JWT-shaped Bearer is refused unverified, so a `relu_`
  key, a machine token, or an OAuth JWT (MCP clients are read-capped) can't
  mint. A read-only credential must never turn into a write one; a session token
  can't be derived from a key because the api-key plugin issues no sessions. Mint needs a `verified`
  `org_claims` row on the source's org (403 otherwise). A missing or soft-deleted
  source is a 404. The cap is 5 active tokens per (user, source), enforced by one
  capped `INSERT … SELECT … WHERE count < 5 AND EXISTS(verified claim)`; over the
  cap is a 409 `api_key_limit`. The plaintext is returned once. Gated on the
  `listing-self-serve-enabled` kill switch, the same one the claim routes use.
  On the cookie lane, mint and revoke also require an `Origin` that is **exactly** the web origin
  (`isExactWebOrigin`, from `WEB_BASE_URL`; loopback off-prod). A missing
  `Origin` is refused. The credentialed CORS allow-list reflects any
  releases-family subdomain, so without this check a compromised sibling origin
  could mint a token with a victim's cookie and read it back. The Bearer lane skips
  the origin check: a browser never attaches a Bearer on its own.
- **Verification:** `verifyApiToken` returns `sourceId` and `principalId`, and
  denies any row that breaks the shape: a source-bound row must carry exactly
  `["publish"]` and a user owner, and `publish` without a source is denied. On
  every request, `resolveAuthUncached` then re-checks the grant
  (`checkPublishBinding` in `queries/publish-tokens.ts`). The source must exist
  and not be soft-deleted, its org must not be soft-deleted, and the owner must
  still hold a `verified` claim on that org. Any miss, or an error while checking,
  resolves to `none` (401 on a write). The binding rides on `AuthContext` as
  `publishSourceId`.
- **Route gating (double check):** `createAuthMiddleware` lets an under-scoped
  token through only when it carries `publishSourceId`, the gate requires
  `write` (never `admin`), the method is `POST`, and `isPublishBatchPath` matches
  `/v1/sources/:slug/releases/batch` or
  `/v1/orgs/:orgSlug/sources/:sourceSlug/releases/batch` exactly. Everything else
  gets the usual 403 `insufficient_scope`. `postReleasesBatchHandler` then
  answers 403 when the resolved source isn't the bound one. Batch content checks
  (URL exclusion, suppression, dedup) apply as for any writer. Public GETs still
  work with the token attached. The MCP worker reads a source-bound token as
  anonymous.
- **Claim lapse:** a verified claim has no clock expiry. Its `expires_at` is only
  the pending-proof deadline. "Lapsed" means the claim row is gone (the org was
  deleted, or someone removed it) or is no longer `verified`. There is no
  user-facing claim-revoke route yet. Either way, the token stops working on the
  next request, with no cache in between.
- **Audit:** `logEvent` under `component: "publish-tokens"`:
  `publish-token-minted`, `publish-token-revoked`, `publish-token-mint-denied`,
  and `publish-token-rejected` (reason `claim_missing` / `source_deleted` /
  `source_missing` / `org_deleted` / `source_mismatch` / `binding_check_error`).
  These events never include the token.

### Role provisioning (admin / curator)

A signed-in user's OAuth scope ceiling comes from the Better Auth admin-plugin
`user.role` column — the durable source of truth the entitlement boundary reads
(`apps/api/src/auth/entitlement.ts`: `user`→read, `curator`→read+write,
`admin`→read+write+admin; NULL/unknown → read-only, fail-closed). Roles are
managed through a **root-key-gated** admin route — no redeploy, audited via a
`role-changed` `logEvent` (component `auth`, queryable in Axiom):

- `PATCH /v1/admin/users/role` `{ email | userId, role }` — set a role
  (`apps/api/src/routes/admin-users.ts`). The accepted role set is derived
  from `ROLE_LADDER`, so the route can never drift from the scope boundary;
  unknown role → 400, missing user → 404. "Revoke" = set role back to `user`.
- `GET /v1/admin/users/role?email=|userId=` — read one user's role.
- `GET /v1/admin/users/roles` — list curator/admin users.

The OSS CLI wraps these as `releases admin user set-role | get-role |
list-roles`. **Bootstrap:** the first admin is seeded once by a direct D1 write
(`UPDATE user SET role='admin' WHERE email=…`); thereafter that admin grants
others via the route (or Better Auth's native `setRole` in the browser, which a
role=admin user is authorized for under `adminRoles: ["admin"]`). The former
`OAUTH_ADMIN_USER_IDS` env bootstrap has been removed (#1484).

### OAuth client provisioning (admin/oauth)

OAuth clients for "Sign in with Releases" are provisioned two ways: via a
root-key-gated admin surface (for first-party / `trusted` `skip_consent` clients),
and — now that agent-run MCP clients need to self-register — via **RFC 7591
dynamic client registration** at the public `/oauth2/register` endpoint
(`allowDynamicClientRegistration: true`). DCR clients are always untrusted (they
hit the consent page), forced public/PKCE (`token_endpoint_auth_method: "none"`,
no `client_secret`), and stored with a fixed capability ceiling of identity
scopes + `read` (`DCR_SCOPES` in `auth/entitlement.ts`) — never `write` or
`admin`, never `skip_consent`. Discovery still lists the full ladder on
`scopes_supported` for first-party clients; DCR does not inherit that list.
`token_endpoint_auth_methods_supported` and `grant_types_supported` are clamped
to what open DCR stores (`["none"]`, and `authorization_code` + `refresh_token`)
so a registering client cannot select `private_key_jwt`, a client secret, or
`client_credentials` (see [mcp-cimd-interop.md](mcp-cimd-interop.md)).
Admin-provisioned confidential and M2M clients still use the token endpoint.
Role-clamp at issuance is a second layer. The endpoint is rate-limited to
5 registrations/min/IP (explicit in `auth/instance.ts`, enforced in deployed prod).
The admin route remains the second sanctioned exception to the
"no new `/v1/admin/*` CRUD" rule (alongside role provisioning).

- `POST /v1/admin/oauth/clients` — create a client. Body: `redirectUris`
  (required, non-empty), `scopes` (required, non-empty), optional `name`,
  `trusted` (→ `skip_consent`, first-party only), `official` (default `true`;
  see consent trust below), `tokenEndpointAuthMethod`
  (`none` ⇒ a secretless **public/PKCE** client, e.g. the MCP client), `type`,
  `grantTypes`, `requirePKCE`, `clientUri`, `logoUri`. Returns the
  `reloc_`-prefixed `clientSecret` **once** (null for a public client).
- `GET /v1/admin/oauth/clients` · `GET /v1/admin/oauth/clients/:clientId` —
  list/get public, secret-free client fields.
- `PATCH /v1/admin/oauth/clients/:clientId { disabled?, trusted?, official? }` —
  disable is a true kill switch (the AS rejects disabled clients at authorize/
  token/introspect); `trusted` toggles `skip_consent`; `official` toggles the
  consent page's verified badge (works on DCR/CIMD rows too).
- `POST /v1/admin/oauth/clients/:clientId/rotate-secret` — new `reloc_` secret,
  returned once; 400 for a public client.
- `DELETE /v1/admin/oauth/clients/:clientId`.

All mutations emit an audited `logEvent` (`actor: "root-key"`). The plugin's
session-gated self-service write endpoints (`/api/auth/oauth2/{create,update,
delete}-client`, `/api/auth/oauth2/client/rotate-secret`) are restricted to `role=admin`.
The #1480 entitlement ceiling still applies regardless of client trust.

MCP clients that support **Client ID Metadata Documents** (CIMD, #2409) skip
registration: they send an HTTPS URL as `client_id` (Claude's is
`https://claude.ai/oauth/mcp-oauth-client-metadata`), and `@better-auth/cimd`
fetches that document on first authorize and persists a row keyed by the URL
(`client_discovery_id = "cimd"`). AS metadata advertises
`client_id_metadata_document_supported: true`. CIMD rows get the same ceiling as
DCR: `DCR_SCOPES`, consent required, no shared secret, PKCE. A document asking for
more (a wider `scope`, `skip_consent`, a secret auth method) is refused. The fetch
goes through a Workers transport (`auth/oauth-cimd.ts`) that never follows
redirects. See [mcp-cimd-interop.md §0](mcp-cimd-interop.md#0-cimd-url-client-ids).

**Consent trust.** DCR and CIMD clients choose their own `client_name`,
`logo_uri`, and `client_uri`, so a client can register as "Claude" with
`client_uri: https://claude.ai` and a redirect to its own server. The consent
page (`/oauth/consent`) therefore never shows `client_uri`. It shows where the
code goes, read from the signed `redirect_uri` in the consent query: a web host,
"an app on this device" for a loopback redirect, or "the `scheme://` app" for a
private-use scheme. It then picks one of three trust tiers
(`apps/web/src/lib/oauth-redirect-destination.ts`):

| Client                                              | Consent page shows                                              |
| --------------------------------------------------- | --------------------------------------------------------------- |
| `official` (operator-set `metadata.official`)       | "Verified by Releases Index" badge                              |
| Unverified, loopback or private-use-scheme redirect | Muted "Unverified · name and logo are provided by the app" note |
| Unverified, web redirect (or unknown)               | Amber warning naming the redirect host                          |

The API adds `official` to `/oauth2/public-client{,-prelogin}` in an after-hook
(`auth/oauth-public-client.ts`). A failed lookup returns `false`. Only the
admin route writes the flag. The DCR sanitizer strips `official` and `metadata`
from register bodies, and CIMD documents carrying either field are stored with
`metadata: null`.

### Resource-server JWT verification (#1483)

The REST API worker and the MCP worker accept the AS's JWT access tokens as a
fifth credential lane (alongside `relk_`, `relu_`, the static root key, and — REST
only — the Better Auth session cookie). A "Sign in with Releases" token thus
grants `read`/`write`/`admin` on those surfaces.

- **Shared verifier** — `@releases/lib/oauth-jwt` (`isJwtShaped`,
  `verifyOAuthJwt`, `extractApiScopes`). Worker-safe and deliberately
  **better-auth-free**: `apps/mcp` must not import the AS (the zod-pin would
  split zod and break the MCP SDK's nested-zod tool schemas), so verification is
  `jose.jwtVerify` against a cached `createRemoteJWKSet(${issuer}/api/auth/jwks)`.
  It checks the signature, `iss`, `aud`, and `exp`, and returns `null` on any
  failure (callers treat that exactly like an invalid opaque token).
- **Scope** comes from the token's `scope` claim, intersected with the
  `read`/`write`/`admin` ladder. The claim is already clamped to the user's live
  role at issuance (`customAccessTokenClaims` → entitlement.ts), so the resource
  server **trusts it and never re-derives scope**.
- **Issuer / audience.** Issuer = the AS origin (`BETTER_AUTH_URL`,
  `https://api.releases.sh` in prod). The API worker's own audience is that same
  origin; the MCP worker's audience is its origin (`https://mcp.releases.sh`,
  already in `OAUTH_RESOURCE_AUDIENCES` alongside the advertised
  `https://agents.releases.sh`), set via the MCP wrangler vars
  `OAUTH_JWT_ISSUER` / `OAUTH_JWT_AUDIENCE` (staging overrides both). Both
  resource servers also accept the MCP `/mcp` transport URL as `aud` (generic
  clients send either form). On Better Auth 1.7 the accepted set is the plugin's
  persisted `resources` model (an `oauth_resource` row per identifier, seeded at
  boot with the default `insertOnly` mode) rather than the 1.6 flat
  `validAudiences` list; the identifiers are unchanged, so the MCP worker's
  `OAUTH_JWT_AUDIENCE` needed no edit. The same list is passed as
  `clientRegistrationAllowedResources` so a DCR client may still request them.
  **`enforcePerClientResources` is set to `false`.** It defaults to `true` in
  1.7, which requires every client to be linked to each requested `resource`
  through an `oauth_client_resource` row and otherwise fails the authorize with
  `error=invalid_target`. MCP clients send `resource` as an authorize/token
  parameter, never as a DCR field, so no client is ever linked; `false` restores
  the 1.6 behavior where any registered client may target an enabled resource,
  with the token still `aud`-bound to the one requested.
  The API worker additionally accepts
  same-environment MCP origin and `/mcp` so follows tools can forward the
  caller's JWT to `/v1/me/*`. A token minted for a _different_ environment's
  MCP host still fails. See [mcp-cimd-interop.md](mcp-cimd-interop.md).
- **Refresh-token rotation grace.** `oauthProvider({ refreshTokenReuseInterval: 60 })`:
  a refresh token presented again within 60s of its rotation replays the stored
  rotation response instead of revoking the token family. Without it, concurrent
  refreshers and network retries — routine for an MCP client holding one session
  across several tabs or processes — trip reuse detection and force a full
  re-authorization. Persisted in the `oauth_refresh_token.rotation_replay_*`
  columns; the option exists only on Better Auth 1.7+.
- **Additive, fail-consistent.** A JWT principal carries no forwardable
  credential (`token: null`), so MCP downstream `/v1/lookups` calls fall back to
  the root key (same as the `relu_` lane) and a JWT identity does **not** open
  the staging MCP access gate. A verification failure is ignored on a public
  read (stays public) and rejected on a write/admin route — never a new mandatory
  gate on the previously-unauthenticated MCP path (constraint carried from
  #1482). JWT principals have no `api_tokens` row, so the `last_used_at` machine
  lane is skipped for their `oauth_<sub>` token id.
- **Discovery surface.** The REST API worker is itself an OAuth resource server,
  so it serves its own RFC 9728 metadata at
  `GET /.well-known/oauth-protected-resource` (`{ resource: <API origin>,
  authorization_servers: [<origin>/api/auth], scopes_supported,
  bearer_methods_supported }`, built by `buildApiProtectedResourceMetadata` in
  `oauth-discovery.ts`), mirroring the MCP worker's surface (see
  [mcp.md → OAuth discovery surface](mcp.md#oauth-discovery-surface-rfc-9728)).
  `resource` is the bare origin (= the verified `aud`); the issuer carries the
  `/api/auth` basePath. The verifier fetches JWKS from
  `${issuer}/api/auth/jwks` server-to-server, so the **staging access gate
  exempts `/api/auth/jwks`** (`STAGING_GATE_EXEMPT_PATHS` in
  `middleware/staging-access.ts`) — that outbound fetch can't carry the staging
  key, and JWKS is public key material in prod anyway.

## Cached latest-releases endpoint

`GET /v1/releases/latest` is the unified feed endpoint behind CLI `tail`/`latest`
and (eventually) the public homepage activity feed. Params: `count` (1..100,
default 10), `source` (slug or id), `org` (slug or id, mutually exclusive
with `source`), and `include_coverage` (default false, hides coverage-side
rows).

Only the **default unfiltered shape** (no `source`, no `org`, default `count`,
`include_coverage=false`) is KV-cached — that's the homepage feed and the
`tail -f` hot path, and it collapses to a single key. Filtered variants fall
through to D1 directly (which handles the cardinality comfortably — see
issue #333 comments for the cost model). The handler sets
`X-Cache: HIT|MISS` on cached responses and `X-Cache: BYPASS` on
fall-through. Cache entries live in the `LATEST_CACHE` KV namespace
(`apps/api/src/lib/latest-cache.ts`) for 300 seconds; write-back on miss
is fire-and-forget via `ctx.waitUntil`. The 300s TTL is now a fallback
ceiling rather than the freshness floor: `invalidateLatestCache` purges
the cached key immediately after each publish (see
[events.md](events.md)), so typical staleness drops to seconds once
`INVALIDATION_ENABLED` is flipped to `"true"`.

Cache keys are built from the sorted filter params under prefix `latest:v1:`,
keyed on resolved source/org IDs so two callers for the same entity (slug
vs id) collapse onto the same entry. `ALLOWLISTED_CACHE_KEYS` in the cache
module is the hook for promoting specific filtered shapes (e.g., a hot org
page) into the cached set — empty by default; additions are an explicit
decision backed by analytics.

`tail --follow` polls this same cached endpoint with no extra params so every
follow-poller collapses onto the shared cache entry. Novelty detection lives
client-side via an in-memory seen-id set, not a server-side `since` filter —
a per-client `since` would fork the cache key and defeat the point.

## Rate limiting

`publicRateLimitMiddleware` (`apps/api/src/middleware/rate-limit.ts`) applies two independent Cloudflare Workers Rate Limiting bindings, each behind its own kill switch (both off by default, so initial deploys change nothing). Limit values live on the bindings in `wrangler.jsonc` — keep them out of user-facing docs. State is per-colo (CF constraint), not global. Wired only onto the public-read route group + `/graphql` in `apps/api/src/index.ts`, and only acts on safe (read) methods; admin routes are already key-gated.

- **Anonymous reads → per-IP** (`PUBLIC_RATE_LIMITER`, gated by `RATE_LIMIT_ENABLED`). An invalid/unrecognized Bearer credential falls here too, so a bogus token can't dodge the IP cap.
- **`relk_` tokens → per-token** (`TOKEN_RATE_LIMITER`, keyed by `tokenId`, gated by `TOKEN_RATE_LIMIT_ENABLED`). Closes the old "any valid token = unlimited" gap (#1100). On a 429 the response carries a distinct `"token"` policy in `RateLimit-Policy` and a `rate-limit`/`token-throttled` structured log. A flat quota for now; scope-tiered ceilings are deferred until user-facing tokens exist.
- **Exempt:** the static root key (CLI/MCP/scripts) and the trusted web-frontend proxy (`X-Releases-Proxy-Key`) bypass both limiters, so server-to-server and tooling traffic is never throttled.
- **Tier ladder:** anonymous per-IP (120/min, `PUBLIC_RATE_LIMITER`), authenticated free account per-userId (300/min, `USER_RATE_LIMITER` — `relu_` keys + OAuth-JWT users), machine per-token (600/min, `TOKEN_RATE_LIMITER`). Account-tier `relu_` verification is cached in `CREDENTIAL_CACHE` (~60s). Every limited request emits a `rate-limit`/`decision` log event (hashed `consumerRef` + `tier` + `rateLimited`) — the admin-queryable consumption stream in Axiom. Shared tier logic: `@releases/lib/rate-limit-tiers`.

Flip either var to `"true"` in `apps/api/wrangler.jsonc` and redeploy to activate.

### Auth-endpoint brute-force limiter (`/api/auth/*`)

Separate from the read-surface tiers above: Better Auth's own brute-force limiter protects the sign-in/up/credential endpoints. Originally `storage: "database"`, which made every tracked attempt a D1 read+write — a distributed credential-stuffing flood could write-amplify into the shared D1 and degrade unrelated traffic (#1728). It's now two layers, neither of which writes to D1 under flood:

- **Edge (per-IP, first gate):** a CF-native `AUTH_RATE_LIMITER` binding fronts **POST** `/api/auth/*` in the `src/index.ts` handler (`selectAuthEdgeLimiter`), rejecting abusive per-IP volume with a 429 before the auth instance is even built — no DB/KV write. GET session reads (`/get-session`, often polled behind shared NAT) are exempt. Kill switch `AUTH_EDGE_RATE_LIMIT_ENABLED` (default-on; only `"false"` opts out); absent binding (staging) → no-op.
- **Per-key (second layer, off D1):** when the dedicated `AUTH_RATE_LIMIT_KV` namespace is bound, `createAuth` wires `rateLimit.customStorage` (`auth/rate-limit-kv.ts`) so the per-key (IP+path) counters upsert to KV instead of D1; counters auto-expire (`AUTH_RATE_LIMIT_KV_TTL_SECONDS`). `customStorage` (not `secondaryStorage`) keeps sessions/verification on D1 — only the counters move. This path is the non-atomic check-then-increment (KV has no atomic `consume`), so per-key counting is best-effort under KV's eventual consistency; the strict edge limiter is the precise first gate. Absent binding → falls back to `storage: "database"` (local dev / staging). Fail-closed: `enabled` stays on in prod regardless of storage.
- **Residual (distributed botnets across many IPs):** the edge cap bounds per-IP D1/KV pressure but not aggregate volume from thousands of distinct IPs; an account-level Cloudflare WAF rate-limiting rule on the auth paths is the independent control for that (out of band, not in the worker).

## Schema + deployment

The API Worker lives at `apps/api/` and shares the Drizzle schema from `@buildinternet/releases-core/schema` (`packages/core/src/schema.ts`). D1 migrations are in `apps/api/migrations/`. Deploy with `cd apps/api && wrangler deploy`.

## Migrations

D1 schema DDL lives exclusively in `apps/api/migrations/`. Prod applies it via `wrangler d1 migrations apply --remote` (automated in the API-worker deploy). Tests apply the same files via `tests/db-helper.ts` → `applyMigrations(sqlite)`, ensuring prod and tests share a single schema history. `schema.ts` is the source of truth for drizzle ORM types and drizzle-kit introspection; `drizzle-kit generate` exists as a scaffold only — its output is gitignored under `.drizzle-out/`.

**`20260429000000_discovery_column.sql`** adds a `discovery TEXT` column (nullable, indexed) to both `organizations` and `sources`. Values: `'curated'` (backfilled on all pre-existing rows), `'agent'` (set by the discovery agent when it creates a row), `'on_demand'` (set by `POST /v1/lookups`). The column is the queryable handle for admin tooling and AI-feature gates (overviews, summarization, playbook regen all skip `discovery = 'on_demand'`). Per-source detail about on-demand materializations lives under `sources.metadata.lookup` (`{ coordinate, fetchedAt, lastRefreshedAt, emptyResult }`).

New migrations use a timestamp prefix (`YYYYMMDDHHMMSS_slug.sql`) to prevent filename collisions when two branches generate migrations concurrently. Existing numeric files (`0000..0011`) stay as-is — renaming them would break `d1_migrations` tracking state on already-migrated DBs. Wrangler sorts D1 files alphabetically and `"0011"` sorts before `"20260413..."`, so mixed ordering works. When two branches still manage to touch the same underlying table, resolve with a trivial merge of the conflicting files.

CI enforces two guardrails on every PR: `scripts/check-migration-filenames.sh` rejects new migration files added with a legacy `NNNN_` prefix, and a drift check runs `bunx drizzle-kit generate` against a clean data dir and fails if any schema change is detected (catches "edited `schema.ts` but forgot to run `bun run db:generate`"). Run the filename check locally with `bun run db:check-filenames`.

## Sessions + cron

Session management: `task list` shows active sessions, `task cancel <id>` requests cancellation. Sessions track active source slugs for duplicate detection — the CLI refuses to start a fetch if overlapping sources are already in-flight.

Cron polling: the API Worker still runs an hourly `scheduled` handler, but it no longer fetches anything itself — per-source scheduling lives on the `SourceActor` Durable Object (below), and the hourly tick is a re-seed heartbeat for actors that have no pending alarm. Configure `GITHUB_TOKEN` as a Worker secret for GitHub source access. Tier intervals are controlled by `fetchPriority` on each source.

Workflows-based ingest (issue #486, follow-on to #482): every per-source fetch runs as a `POLL_AND_FETCH_WORKFLOW` instance, with step-level retries around `fetch-and-persist`, `embed-releases`, `refresh-changelog-file`, `embed-changelog-chunks`, and `invalidate-latest-cache`. The embed steps get 5 retries × 30s exponential — the whole reason for the migration is ride-out tolerance for Voyage 429s mid-source. `packages/search/src/embed-releases.ts` and `embed-changelog-pipeline.ts` accept an opt-in `throwOnError` so the workflow can actually observe failures; default callers stay fire-and-forget. Instances are `create()`d from each source's `SourceActor` alarm (the hourly cron no longer `createBatch`es them — see below), and the daily scrape-agent sweep workflow was retired with the OrgActor drain (#1822).

### SourceActor — per-source fetch scheduling (#1776)

A per-source Durable Object (`SOURCE_ACTOR.getByName(sourceId)`, `apps/api/src/source-actor.ts`) that owns a single source's fetch lifecycle: its own alarm-driven timer, tier cadence (normal 4h / low 24h), smart-fetch backoff, and single-threaded serialization. Every source self-schedules — the actor is the **sole per-source fetch driver**, and the hourly poll cron survives only as an idempotent re-seed heartbeat: it unions currently-due sources with active sources whose D1 mirror says the actor is unmanaged / missing `nextAlarmAt` (#2286) and calls `ensureScheduled` on each (idempotent when a live future alarm is already pending; a leftover _past_ `getAlarm()` is treated as missing so a dropped timer cannot no-op forever). Binding absent ⇒ nothing to drive — there is no cron-driven fetch fallback. **Division of labor: the DO owns the timer + mutex only — the proven `PollAndFetchWorkflow` still does all fetch/parse/embed/ingest, `create()`d from the alarm.** The actor never recomputes backoff: each alarm re-reads the source's D1 row and derives the next-due time from `computeFetchState()` (the same helper the dev fetch-plan panel uses), since the workflow already writes `last_polled_at` / `next_fetch_after` / `consecutive_no_change` to D1. Not-due ⇒ reschedule forward (alarms are ~free, so this is idempotent — a double-fire just re-reads D1); due ⇒ fire one ingest workflow + reschedule one interval out; `paused` / firecrawl (webhook-driven) / org-paused ⇒ stop. A never-polled source (`null last_polled_at`) fetches on its first alarm rather than waiting a full interval. Double-fires are prevented by an in-flight guard (a 15-min `SAFETY_WINDOW` longer than the worst-case ingest run) plus a workflow instance id bucketed by that window, so a spurious re-alarm collides on the id instead of spawning a second run. Admin fetch (`POST /v1/sources/:id/fetch` and `POST /v1/workflows/update`), unpause / tier PATCH, org unpause, and Firecrawl disable all force-arm the actor so the `sources.actor_*` mirror shows `actor_managed = 1` with a scheduled `actor_next_alarm_at`. Operators can also re-arm one source or sweep the unmanaged fleet via `POST /v1/workflows/rearm-source-actors` (`{ sourceId }` or `{ all: true }`; fleet sweep defaults to `dryRun: true`). `GET /v1/admin/sources/health` reports `meta.unmanagedActors`.

The rollout scaffolding is gone (#1819). The actor originally shipped behind the Flagship boolean `source-actor-enabled` plus a `SOURCE_ACTOR_COHORT_PCT` wrangler var, ramped to 100%, and then the cohort predicate (`isSourceActorManaged`), the flag, the var, and the cron's per-source workflow fan-out were deleted in one pass — rollback is a code revert + redeploy, not a flag flip (the same prove-then-delete treatment as the OrgActor and deterministic-update flags below). What survives of that module is the seed-jitter helper (`apps/api/src/lib/sources/source-actor-seed.ts`): a (re-)seeded first alarm is spread across a 5-min window so simultaneously-overdue sources don't thunder; after the first fetch each source's `last_polled_at` differs, so subsequent alarms land at distinct times (emergent jitter). D1 stays the system of record — DO storage holds only derived, rehydratable coordination state (re-read from D1 every alarm, so eviction is free); a best-effort write-through mirror into the `sources.actor_managed` / `actor_next_alarm_at` / `actor_last_alarm_at` columns keeps the dev fetch-plan panel showing actor status and feeds the cron's unmanaged sweep. It lived in `metadata.sourceActor` until it was promoted to columns so each alarm stops rewriting the whole metadata blob. The three per-source coordination bolt-ons that emulated a mutex on the **MA scrape/agent delegation path** (the KV `ma:active:src:*` lock, the update session-dedup window, and the `skipDelegation` guard) were subsequently retired onto the actor as well (#1780/#1814/#1816). Cross-source reconciliation (`ProductActor`) stays deferred (#1775/#1777). History: `docs/plans/durable-objects-exploration.md` (design exploration), `docs/superpowers/specs/2026-07-01-source-actor-scaffolding-removal-design.md` (removal spec); epic #1778.

### OrgActor — per-org scrape/agent drain (#1777)

Retires the `force-drain-sweep` (#518) producer and `scrape-agent-sweep` (#482) consumer crons by moving both jobs onto the actor model the `SourceActor` established above. A `type in (scrape, agent)` source gets flagged — `changeDetectedAt` set — inside the `PollAndFetchWorkflow` poll step (`pollOne`) when its `changeDetector` reports a change, or self-flagged when the detector is `unreliable`/`absent` or the source is stale (`lastFetchedAt` older than `FORCE_DRAIN_STALE_HOURS`, default 72h), which is the same signal the retired force-drain-sweep used to set on a cron tick. **The producer arms `OrgActor` the instant it sets the flag** (#1946 phase 2): `pollOne` calls the shared `notifyOrgDrain` (`apps/api/src/lib/sources/org-drain-notify.ts` → `ORG_ACTOR.getByName(orgId).ensureDrainScheduled(orgId)`, an in-worker DO RPC) as it finishes, so the drain arms within the same alarm that flagged the source — no arming lag. `SourceActor.alarm()` keeps a second, backstop notify driven off the `Source` row it loads at the **top** of `alarm()`: on the alarm whose own workflow just flagged the source the eager path already armed the drain, and this re-arms on every subsequent alarm while the flag persists — the at-least-once safety net for a stranded source whose eager notify was dropped. `ensureDrainScheduled` is idempotent (arms a jittered alarm on the per-org `OrgActor` DO — `apps/api/src/org-actor.ts` — only when none is pending), so the eager + backstop notifies firing for the same flag is harmless. Before #1946 phase 2 only the backstop existed, so first arming could lag the flag by up to one tier interval (4h/24h). On its own alarm, `OrgActor` queries its org's flagged scrape/agent candidates (the same filter the retired sweep used: not paused/hidden/firecrawl/feed, org not `fetch_paused`) and dispatches a single deterministic update run for the batch via `startDeterministicUpdate` (`apps/api/src/lib/sources/update-dispatch.ts`, #1946) — one run per org per drain pass, same as the sweep. The `OrgActor` holds no budget or lock logic of its own: the shared dispatch gate enforces the kill switch, the per-org ($2/day) and global ($15/day) spend cap (`checkSpendCap`, counters in the shared `LATEST_CACHE` KV namespace), and the per-source scrape lock (#1815) before creating the workflow instance, so a refused dispatch (cap hit or locked) is logged and dropped — the source stays flagged and re-drains on the next `SourceActor` notify, since the recurring poll alarm is the at-least-once safety net (no markers table needed).

This is the only scrape/agent drain path. It originally shipped behind the Flagship boolean `org-drain-actor-enabled`, with the legacy `force-drain-sweep` (#518) + `scrape-agent-sweep` (#482) crons as the flag-off fallback; once the actor path proved stable in prod both crons and the flag were retired (#1822/#1888), so the actor path now runs unconditionally and rollback is a code revert + redeploy rather than a flag flip. The per-source scrape lock (#1815) guards against double-dispatch. The candidate query the `OrgActor` uses now lives in `apps/api/src/lib/sources/drain-candidates.ts` (`queryCandidates`), relocated out of the deleted sweep cron. Design: `docs/superpowers/specs/2026-07-01-orgactor-drain-coordinator-design.md`; plan: `docs/superpowers/plans/2026-07-01-orgactor-drain-coordinator.md`.

#### Deterministic update runs (#1878 → #1946)

A routine update is a deterministic fetch→extract pipeline: every real decision (URL, crawl vs render, incremental vs seed, dedup, retry) lives in `scrapeFetch` (`packages/adapters/src/scrape-fetch.ts`, shared with the local-ingest skill's fetch step). #1878 removed the Haiku worker-agent shell (a fixed ~19k-token prompt+skills+playbook cache-creation tax, ~84% of session cost) but left the loop running inside the (now-retired) discovery worker's `ManagedAgentsSession` DO behind a `POST /update` service boundary. #1946 phase 1 removed that boundary too: update runs now execute as the API worker's **`DeterministicUpdateWorkflow`** (`apps/api/src/workflows/deterministic-update.ts`), one `step.do` per source, dispatched through the shared `startDeterministicUpdate` gate (`lib/sources/update-dispatch.ts`: kill switch → spend cap → per-source lock → `create()`). All three dispatchers use the gate: the OrgActor drain above, `POST /v1/workflows/update` (unchanged wire contract for the CLI: 202 `{sessionId, status: "running"}` / 409 + `Retry-After` / 429 / 503), and the poll-fetch summary-only crawl-feed delegation (which replaced the retired `startManagedFetchSession` RPC; a refused dispatch there stamps a short `nextFetchAfter` cooldown so the source doesn't re-attempt delegation every poll tick). Runs still register with StatusHub (`sessionType: "update"`, `agent: "deterministic"`, id prefix `det-`), so `/v1/sessions/:id` polling is unchanged; per-source extraction sub-calls (incremental Haiku, or the DeepSeek/OpenRouter tool-loop) self-log `ai_usage` — there is no session-level spend to record. `scrapeFetch` still persists through the HTTP API surface, via the `API_SELF` self service binding (same per-call invocation semantics as the old discovery→api hop, now a same-worker self-call). The workflow requires the scrape secrets (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`) and fails the run terminally when they're absent (local/misconfig). The old DO-alarm wall-clock budget (12 min, skip-the-rest) is gone — each source is its own step with a 15-min timeout, so every source in the batch runs. A batch where every source fails is still reported as a terminal session failure. #1946 phase 2 landed the eager `notifyOrgDrain` that removes the OrgActor arming lag (documented above). The Firecrawl fold-in (#1946's remaining phase) and the retirement of the discovery worker itself have since landed — onboarding now runs through Claude Code sessions (see [local-ingest.md](local-ingest.md)) rather than a hosted worker.

## Display URL vs. fetch routing

`source.url` is the canonical, human-readable address — what we link people to from the catalog, search results, and rendered release rows. Fetch routing lives in `source.metadata`. The two intentionally diverge: machine-friendly endpoints (RSS, GitHub APIs, raw markdown) feed ingest; the human-friendly page is the only thing users ever see.

Today's example: a `scrape` source's `source.url` points at the docs/changelog page, while `metadata.feedUrl` (auto-discovered on first add) is the actual RSS/Atom/JSON feed the cron polls and parses. The same principle applies to GitHub-backed docs pages via `metadata.githubUrl` (#831): when a docs page is generated from a GitHub-hosted CHANGELOG, set `metadata.githubUrl = "https://github.com/owner/repo"` to make the cron and onboarding paths fetch from the repo's GitHub releases API while keeping `source.url` pointed at the docs page. Each ingested release URL is rewritten through `synthesizeReleaseUrl` (default: `${sourceUrl}#${versionDashed}` — Mintlify anchor convention) so dedup against any pre-existing scrape rows lines up via `UNIQUE(source_id, url)`. Per-product anchor schemes go in `metadata.releaseUrlTemplate` (`${sourceUrl}`, `${version}`, `${versionDashed}` placeholders).

When adding a new fetch backend, the test is: would a human ever want to land on this URL directly? If no, it goes in metadata, not `source.url`.

## Feed change detection + retier

`releases admin source poll` uses HTTP HEAD requests to flag sources with upstream changes (`changeDetectedAt` column). `releases admin source fetch` uses HEAD as a pre-filter to skip unchanged feeds. Both are purely mechanical — no AI or content parsing involved. The API Worker's hourly cron polls feed sources on tier-based intervals (`fetchPriority`: normal=4h, low=24h, paused=never) and directly fetches changed sources that have a usable feed path — `feed`, `github`, and `scrape` sources whose `metadata.feedUrl` was auto-discovered on first add. Agent sources and scrape sources without a feed are flagged (`changeDetectedAt`) and drained by the per-org `OrgActor` DO, which dispatches one deterministic update run per org through the shared `startDeterministicUpdate` gate (see [OrgActor — per-org scrape/agent drain](#orgactor--per-org-scrapeagent-drain-1777) above); the standalone daily scrape-no-feed sweep cron was retired in that migration (#1822). These sources can also be drained manually via `releases admin source fetch --changed`.

Self-healing: a `feedUrl` that returns 4xx is tracked via `metadata.feed4xxStreak` (incremented on every 4xx, reset on success). After `FEED_4XX_INVALIDATE_THRESHOLD` (5) consecutive 4xx, the cron clears the feed metadata and resets `noFeedFound: false` so the next fetch re-discovers from the source URL. Sub-threshold 4xx deliberately skips the generic `consecutiveErrors` backoff — it would push the next retry out by hours and slow self-healing. 5xx remains a transient error and applies normal backoff.

A second daily cron at 03:00 UTC (`apps/api/src/cron/retier.ts`) recomputes `fetchPriority` from the median `publishedAt` gap in the last 180 days: ≤14d → normal, 14-90d → low, >90d preserves the current tier. Never auto-pauses (`paused_reason` and `paused_at` distinguish a manual pause from an automatic one; this job still never writes `paused`), never touches sources that are already `paused`, and skips tier changes for sources with <3 releases of signal. The retier persists its signal on every source it evaluates via `sources.medianGapDays` (REAL; null when <3 releases of signal) and `sources.lastRetieredAt` (ISO timestamp); the API returns both on `GET /v1/sources`, and the dev-gated status dashboard (`apps/web/src/app/admin/status/`) renders them as a Cadence column that flags mismatches between cadence and tier (e.g. a paused source still shipping on a 5-day median). The `lastPolledAt` column tracks when each source was last polled by the cron.

## List endpoints

`GET /v1/sources` supports `?limit=<n>` (default 100, hard cap 500) and either `?offset=<n>` or `?page=<n>` (1-indexed). Returns a bare `SourceWithOrg[]` by default for backward compatibility. Pass `?envelope=true` to get a paginated shape: `{ items, pagination: { page, pageSize, returned, totalItems, totalPages, hasMore } }`. The envelope path runs one extra COUNT query against the same `whereClause`, so it's cheap but not free — callers that only need one page's data can stick with the bare array. The published `@buildinternet/releases-core/cli-contracts` types (`ListResponse<T>`, `Pagination`) match this shape.

CLI-facing list endpoints added before v1 return the envelope by default: `GET /v1/orgs`, `GET /v1/sessions`, `GET /v1/admin/blocklist`, `GET /v1/orgs/:slug/ignored-urls`, `GET /v1/products`, `GET /v1/orgs/:slug/accounts`, and `GET /v1/orgs/:slug/tags`. They all accept `?limit=<n>` and `?page=<n>` with `DEFAULT_PAGE_SIZE` from `@buildinternet/releases-core/cli-contracts` (500) as both the default and hard cap. The shared API helper is `apps/api/src/lib/pagination.ts`; use it for new page/limit list endpoints unless the endpoint has an existing cursor contract. Some routes keep single-row lookup modes (`?single=true`, `?platform=...`) returning their legacy raw row/null shape.

## Realtime streaming

`GET /v1/releases/stream` is a public WebSocket that emits `release.created`
events as they land in D1. Backed by the global `ReleaseHub` Durable Object
with hibernation. The CLI's `tail -f` uses this stream in remote mode and
falls back to polling `/v1/releases/latest` on transport failure or
`snapshot_gap`. See [events.md](./events.md).

## Publish tokens (summary)

**Publish tokens (#2373)**: a verified claim holder mints a `relk_` token bound to ONE source (`api_tokens.source_id`, scope `publish`, off the ladder) via session-only `/v1/me/publish-tokens` (cookie + exact web origin, or a one-shot device-approval session as Bearer, #2388 — never a key or JWT; web UI on `/account/webhooks`, #2387); it passes auth only on `POST` to that source's two `releases/batch` routes (middleware path allowlist + handler source check), and the claim/source is re-checked every request, fail closed. Ending a claim (`DELETE /v1/listing/claims/:id` for the owner, `DELETE /v1/orgs/:slug/claims/:id` for admins, kept as `revoked`, #2389) stops its tokens on the next request. See [remote-mode.md → Publish tokens](remote-mode.md).

## Stripe customer registration

**Stripe customer registration** (`@better-auth/stripe`, billing groundwork — customer management only, no subscriptions yet): `createCustomerOnSignUp` creates a Stripe Customer per user, linked via `user.stripeCustomerId`. GATED on BOTH `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` resolving (`buildStripePlugin`, same inert-until-provisioned seam as dash/sentinel/social) — secrets bound via Secrets Store (prod bound; staging deliberately unbound until its sandbox Stripe secrets exist — the gate keeps it inert). Worker-compat: Stripe client uses `Stripe.createFetchHttpClient()`. Webhook served at `/api/auth/stripe/webhook` (existing `/api/auth/*` catch-all).

## Passkeys

**Passkeys** (`@better-auth/passkey`, WebAuthn/FIDO2): always-on (no flag, like magic link) — adds the `passkey` table and `signIn.passkey` / `passkey.{add,list,update,delete}` endpoints. **`rpID`/`origin` are pinned to the WEB origin via `derivePasskeyRp(env)` (from `WEB_BASE_URL`), NOT the plugin's `baseURL`-derived default** — the ceremony runs in the browser on `releases.sh`, not the API worker on `api.releases.sh`, so the default would fail every origin/rpID check. The challenge cookie rides the `.releases.sh` cross-subdomain cookie domain. Web: `passkeyClient()` in `auth-client.ts`, a manage panel on `/account` (`passkeys-panel.tsx`), and a passkey button + conditional-UI autofill on the sign-in form. The auth UI itself is **no longer behind `NEXT_PUBLIC_AUTH_UI_ENABLED`** (retired) — it follows `AUTH_CONFIGURED` (= `NEXT_PUBLIC_BETTER_AUTH_URL` set). See [remote-mode.md → Auth model](remote-mode.md).

## Account settings: email change and social connections

**Account settings — email change + social connections:** `/account` also surfaces an `email-panel.tsx` (Better Auth `changeEmail`, server-enabled via `user.changeEmail` — a confirmation link goes to the user's CURRENT address, `updateEmailWithoutVerification` left off) and a `social-connections-panel.tsx` (`listAccounts` / `linkSocial` / `unlinkAccount`; lists/links/unlinks the providers in `NEXT_PUBLIC_AUTH_SOCIAL_PROVIDERS`, self-renders nothing when none are configured, and relies on Better Auth refusing to unlink the last sign-in method). Provider chrome (`SOCIAL_PROVIDERS`, `PROVIDER_META`) is shared with the sign-in form via `apps/web/src/lib/social-providers.tsx`.
