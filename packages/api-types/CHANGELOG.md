# @buildinternet/releases-api-types

## 0.60.3

### Patch Changes

- 471c808: Add an optional `latestDate` to product rows in the sitemap payload, the newest visible release date, used for the product's `<lastmod>`.
- 19f7a96: Record why and when a source was paused, and return `pausedReason`, `pausedAt`, and `unproductiveDrains` on source reads.
- Updated dependencies [19f7a96]
  - @buildinternet/releases-core@0.36.4

## 0.60.2

### Patch Changes

- 4e7f6f8: Keep `format: "uri"` on the https locator fields of the releases.json schema under zod 4.6, and fix the CLI README's plugin link and environment variable list.

## 0.60.1

### Patch Changes

- 3c599a5: `PATCH` source updates accept `unproductiveDrains`, so an operator can reset the drain-convergence counter directly. Moving `fetchPriority` off `paused` clears the counter unless the same request sets it.
- Updated dependencies [3301ad8]
- Updated dependencies [9eb3223]
  - @buildinternet/releases-core@0.36.1

## 0.60.0

### Minor Changes

- 2ff1665: The CLI's org, product and source lookups, the org list, and `releases publish` now go through `@buildinternet/releases-sdk`, typed against the API's wire shapes. That surfaced fields the CLI printed but the API never sent: `releases org get` now shows real Created/Updated times, `releases source show` shows the fetch priority, and `releases org list` replaces its always-empty Updated column with the last release date. In api-types, `OrgDetail` gains `createdAt` / `updatedAt` and types `id` as always present, and `SourceDetail` gains `fetchPriority`.
- 30f025f: The CLI now sends its public API calls (follows, the personalized feed, webhooks, workspaces, release reads, collections, search, domain lookup, changelogs and overviews) through `@buildinternet/releases-sdk`. `releases feed` pages with `--cursor` instead of `--page`, which the API rejects. `releases search` gains `--org`.

  The API now honors three filters the CLI already sent: `org` on `GET /v1/search` (slug or `org_…` id, echoed as `org` / `orgStatus`), `platform` on `GET /v1/orgs`, and `minImportance` on `GET /v1/orgs/:slug/releases`. The SDK's `SearchQuery`, `OrgListQuery` and `OrgReleasesQuery` take them, and api-types adds `org` / `orgStatus` to the search response. Rows of the org and collection release feeds now type `id` as always present, matching what the API returns.

- 144c828: Add Zod schemas for follows and the personalized feed (`FollowSchema`, `FollowsListResponseSchema`, `FollowRequestSchema`, `FollowMutationResponseSchema`, `PersonalizedFeedResponseSchema`), webhook reads, updates and deliveries (`UserWebhookSchema`, `WorkspaceWebhookSchema`, `UpdateWebhookBodySchema`, `WebhookDeliveryRowSchema`, `WebhookDeliveriesResponseSchema`), and API key revocation (`RevokeUserApiKeyResponseSchema`). The existing type names are now inferred from these schemas.
- 21331d2: Add `BatchReleasesBodySchema` and `BatchReleaseInputSchema` for `POST /v1/sources/:slug/releases/batch`, and add `insertedIds` (already returned by the API) to `BatchReleasesResponseSchema`.
- f5266f4: Add Zod schemas for webhook subscriptions, user API keys, the source release feed, and feedback/recommendation submissions. The matching TypeScript types are now inferred from those schemas; their shapes are unchanged.
- 2e256e2: Publish compiled ES modules and type declarations (`dist/`) instead of TypeScript source, so both packages import cleanly in Node, Deno and any bundler, not only in Bun or TypeScript-aware toolchains. Import paths are unchanged.

### Patch Changes

- Updated dependencies [2e256e2]
  - @buildinternet/releases-core@0.36.0

## 0.59.0

### Minor Changes

- 04e7341: Add operator dataset settings and admin listing types, and expose effective dataset selection in sitemap source records.

### Patch Changes

- 36f9761: Name the existing release id when a release URL update conflicts with `UNIQUE(source_id, url)`.

## 0.58.3

### Patch Changes

- 603a69b: Add optional `releaseCount` and `hasOverview` to the org rows of `SitemapPayload`.
- ab56937: Add optional `releaseCount` to the product rows of `SitemapPayload`.

## 0.58.2

### Patch Changes

- 8ea7765: Add `weeklyDigestEnabled` to the collection detail response so clients know whether a collection generates weekly digests.
- 19544ed: Add `CollectionDigestSubscription` and the `/v1/me/collection-digests` response types, for subscribing to a collection's weekly digest by email.
- e04603b: Accept `weeklyDigestEnabled` in the `PATCH /v1/collections/:slug` request body so a collection's weekly digest generation can be turned off (it is on by default for new collections).

## 0.58.1

### Patch Changes

- c9ae102: Add optional `composition` (features / enhancements / bugs counts) to `DigestCoveredRelease`, so digest consumers can show what each covered release contains.
- e4c77be: Add optional `publishedAt` to `DigestCoveredRelease`, so digest consumers can place each covered release on its day of the week.

## 0.58.0

### Minor Changes

- 5caeb2c: Push-publish locators in releases.json. A `github` entry can set `publish: "push"` and a `path` (changelog file or glob) to say the owner publishes that changelog instead of the registry polling it. Core stores `publish` and `path` on `release_locations` so the declaration survives stub promotion. API types accept the locator and return the follow-up setup steps from listing validate.

### Patch Changes

- Updated dependencies [0bb7dbd]
- Updated dependencies [5caeb2c]
  - @buildinternet/releases-core@0.35.0

## 0.57.1

### Patch Changes

- 087f58a: Add `DEVICE_AUTH_PURPOSES`, `DeviceAuthPurpose`, and `isDeviceAuthPurpose` to `api-token`. The CLI sends the purpose as the device-code `scope` (`login`, `keys`, or `publish-tokens`) so the approval page can say what's being approved. API types: no shape changes; bumped to follow the core pin.
- Updated dependencies [087f58a]
  - @buildinternet/releases-core@0.34.0

## 0.57.0

### Minor Changes

- 55d3465: Ending an ownership claim (#2389). Core adds a `revoked` claim status and nullable `org_claims.revoked_at`, `revoked_by`, and `revoke_reason` columns. API types add `revoked` to `OrgClaimStatus`, an optional `revokedAt` on `OrgClaim`, and the admin shapes `AdminOrgClaim`, `ListOrgClaimsResponse`, and `RevokeOrgClaimBody`.

### Patch Changes

- Updated dependencies [55d3465]
  - @buildinternet/releases-core@0.33.0

## 0.56.0

### Minor Changes

- ebe2fd4: Owner-scoped publish tokens (#2373). Core adds `PUBLISH_SCOPE` (`"publish"`, deliberately off the `read ⊂ write ⊂ admin` ladder) and a nullable `api_tokens.source_id` column. API types add the `/v1/me/publish-tokens` shapes: `CreatePublishTokenBody`, `CreatedPublishToken`, `PublishToken`, `ListPublishTokensResponse`, and `RevokePublishTokenResponse`.

### Patch Changes

- Updated dependencies [ebe2fd4]
  - @buildinternet/releases-core@0.32.0

## 0.55.0

### Minor Changes

- 6a5353f: Digest detail sections carry an optional `releases` array (the section's cited releases, resolved server-side), and the detail schema also describes the new `GET /v1/collections/:slug/digests/latest` route.

### Patch Changes

- Updated dependencies [3c77106]
  - @buildinternet/releases-core@0.31.1

## 0.54.0

### Minor Changes

- ccc6d44: Digest covered releases carry the upstream `url`, `product`, and org avatar; digest detail adds parsed `sections`.
- 6caef4b: Search and lookup release hits carry the upstream `url`.

## 0.53.0

### Minor Changes

- 2338326: Add marketing-classifier threshold wire types for `GET/PUT /v1/admin/marketing-classifier` (operator-editable suppression threshold + filtered-source listing). Widen `ClassificationSummary.probability.threshold` from the `0.8` literal to `number` now that the threshold is operator-editable.
- 891fb78: Add wire types for `GET /v1/me/workspaces`, which lists the caller's workspace memberships (#2327).
- fc0ef10: Add match activity to interest-alert list responses: 7-day and 30-day counts plus the latest matched release (#2320).
- 7e24bea: Add the admin interest-alert quality summary shape for `GET /v1/admin/semantic-alerts/summary` (#2312). Counts only — no alert query text.
- 1329c3d: Add semantic alert wire types for `GET/POST/PATCH/DELETE /v1/me/semantic-alerts` and `semanticAlerts` on the notifications settings bootstrap (#2304). Phase 1 stores preferences only.
- 256fdfb: Add workspace webhook wire types for `/v1/workspaces/:workspaceId/webhooks` (#2324).

### Patch Changes

- 7c2c2c7: Type `MeWorkspace.role` as the shared `WorkspaceMemberRole` alias. The allowed values (`owner`, `admin`, `member`) are unchanged.
- Updated dependencies [256fdfb]
  - @buildinternet/releases-core@0.31.0

## 0.52.1

### Patch Changes

- a22c112: Add admin classification analytics response types

## 0.52.0

### Minor Changes

- d2846fe: Add `unmanagedActors` to `ProviderHealthResponse.meta` so admin health can show active sources whose SourceActor alarm is missing.

## 0.51.0

### Minor Changes

- 61c4d28: Add HTTP idempotency primitives from #2238: the `idempotency_records` schema table and the `idempotency_conflict` / `idempotency_in_progress` / `idempotency_unavailable` error codes. api-types is co-bumped per the release convention.

### Patch Changes

- Updated dependencies [61c4d28]
  - @buildinternet/releases-core@0.30.0

## 0.50.1

### Patch Changes

- 2d6d9c3: Deprecate `SitemapReleaseSchema` / `SitemapReleasesPayloadSchema` (and the `SitemapRelease` / `SitemapReleasesPayload` types). `GET /v1/sitemap/releases` was retired (#2219) as consumer-less after `sitemap-releases.xml` was removed from web in #2218. The exports stay for one minor version per the deprecation lane before removal.

## 0.50.0

### Minor Changes

- 3c1fdcd: Add `ProviderHealthSource` and `ProviderHealthResponse` — the wire shape for
  `GET /v1/admin/sources/health`, which reports active sources whose
  `last_fetched_at` has stopped moving.

  The distinction this encodes is deliberate: a source is judged by when it was
  last **successfully evaluated**, not when it last produced a release. A source
  checked an hour ago with nothing new is healthy; a source whose check timestamp
  froze three days ago is broken, however recently it happened to publish. Reading
  staleness off release cadence is what let the 2026-07-23 provider outage look
  like an ordinary quiet stretch for six days.

  `ProviderHealthResponse` carries per-source detail plus aggregate meta
  (`totalActiveSources`, `overdueSources`, `overdueOrgs`, `totalOrgs`) — the org
  spread is what separates one wedged source from a systemic outage. Additive;
  existing responses are unaffected.

## 0.49.0

### Minor Changes

- c2455d1: Mobile-app release cards: lean rendering + cross-promo deprioritization.

  - **api-types:** add `appStore` (platform + icon block, additive/optional) to the
    related-release source rollup (`RelatedReleaseSourceSchema`) — the same block the
    org/product/ticker read paths already resolve. Its presence lets the "From other
    products" related rail render the lean mobile-app card (app icon + iOS/macOS cue)
    instead of the standard headline/thumbnail. Older responses that omit it still parse.
  - **core:** add `IMPORTANCE_HIGH` (= 4) to `@buildinternet/releases-core/importance` —
    the canonical "notable" floor (the web flame threshold), now also aliased by
    `OVERVIEW_HIGH_IMPORTANCE` so the threshold has one value. Also adds the shared
    `isRoutineAppRelease(isAppStore, importance)` predicate used by both the server
    related-rail filter and the client homepage-ticker filter. Additive.

### Patch Changes

- Updated dependencies [18bc9c2]
- Updated dependencies [c2455d1]
  - @buildinternet/releases-core@0.29.0

## 0.48.0

### Minor Changes

- da6803f: Add optional nullable `importance` (AI-scored 1–5) to `SearchReleaseHitSchema`, `RelatedReleaseItemSchema`, and `DigestCoveredReleaseSchema` so search, related rails, and collection digests can surface the same score already on feed/detail release shapes.

## 0.47.0

### Minor Changes

- 5290935: Add wire types for the weekly collection digest read surface: `GET /v1/collections/:slug/digests` (list) and `GET /v1/collections/:slug/digests/:weekStart` (detail, with server-resolved covered-release links). Also add an optional `digests` field to the `GET /v1/sitemap` payload.

### Patch Changes

- 81aa07a: Add `SitemapReleaseSchema` / `SitemapReleasesPayloadSchema` for the new `GET /v1/sitemap/releases` endpoint (curated, importance-gated release sitemap, #1181 scoped down).
- Updated dependencies [4900f5c]
  - @buildinternet/releases-core@0.28.0

## 0.46.0

### Minor Changes

- 423c3d7: Add `?category=` and `?collection=` scoping to `GET /v1/search`. `category` narrows orgs, catalog, and release hits to organizations in a fixed category slug (unknown → 400); `collection` narrows to a curated collection's member orgs (unknown → empty envelope with `collectionStatus: "not_found"`). Both compose with every existing filter. `UnifiedSearchResponseSchema` gains optional `category` / `categoryStatus` and `collection` / `collectionStatus` echo fields, mirroring the existing `domain` / `domainStatus` shape.

## 0.45.1

### Patch Changes

- Updated dependencies [b94d5c0]
  - @buildinternet/releases-core@0.27.0

## 0.45.0

### Minor Changes

- 4b8f335: Add optional `importance` (1–5 AI score) to release shapes and `minImportance` filter on the latest feed.

### Patch Changes

- Updated dependencies [4b8f335]
  - @buildinternet/releases-core@0.26.0

## 0.44.0

### Minor Changes

- 71f132a: Add optional `ogImageUrl` to `ReleaseDetailResponseSchema` / `ReleaseDetail` (#2066): the absolute `media.releases.sh` URL for a release's mirrored OpenGraph image, when one has been generated at ingest time. `null`/absent means no mirrored image exists yet — callers fall back to the on-demand `opengraph-image` route. Additive and optional; older servers omit it.

## 0.43.0

### Minor Changes

- ca892cc: Add `kind` (source + product) and server-resolved `groupSlug`/`groupName` to the `/v1/releases/latest` item shape (`ReleaseLatestItemSchema`). `kind` surfaces the `sources.kind`/`products.kind` classification so read surfaces can detect and deprioritize SDK releases via `resolveSourceKind`; `groupSlug`/`groupName` mirror the web feed's `product ?? source` rollup identity (#1234). All fields are additive and optional — older responses omit them.

  Also add an optional server-derived `thumbnail` (`{ url, alt? } | null`) to the coverage sibling shape (`ReleaseCoverageSiblingSchema`) and to each release item in the lookup payload (`LookupResultPayloadSchema.releases`), so compact release rails can render a visual aid. Additive and optional — older responses omit it.

## 0.42.0

### Minor Changes

- 5920595: Add `aliasDomains` to `OrgListItemSchema` — an org's alternate domains (org-level `domain_aliases`, product-scoped excluded), sorted. Surfaced next to the primary `domain` in catalog rows so a self-declared listing name reads against every domain the org actually controls.
- 7ca4f09: Add `status` and `aliasDomains` to the search org-hit shape (`SearchOrgHitSchema`) so search results can render the same provenance treatment as the catalog row (#2031): the icon-only stub marker and the origin domain with a `+N` hover listing alternate org-level domains. Both fields are additive and optional.

## 0.41.0

### Minor Changes

- 3a7015f: Allow `tags` on `products[]` entries in the `releases.json` v2 manifest. Product tags mirror the existing org-level `tags` (array of 1–60 char strings, max 50) and are reconciled additively into the existing `product_tags` association — never subject to the no-clobber precedence rule, so a manifest can only add product tags, never remove a curator's. The generated JSON Schema (`https://releases.sh/schemas/releases.json`) is regenerated to match.
