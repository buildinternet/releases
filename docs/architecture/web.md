# Web surfaces

The feature reference for everything user-visible: how URLs resolve on releases.sh, how changelogs are sliced for the web and for LLM budgets, Open Graph images, AI org overviews, categories and collections, the image/video media pipeline, entity notices, follows, and the admin hub. Most sections pair a web component with the API routes behind it, so this doc serves both frontend and API work on a feature.

It's a collection of independent features rather than one narrative — use the table of contents / headings to jump to the one you're touching.

## Product and source URLs

One rule: **every product and every source lives at `/[org]/[slug]`.** Products and sources share that namespace, and the API refuses a product or source slug that the other kind already holds in the same org, so the two never compete for a URL. History: #1190 made products resolve product-first and let a product "shadow" a same-slug source, which pushed shadowed and product-member sources to `/sources/:id`. Those state-dependent URLs moved whenever an editor wrapped a source or added a product, and the rules were reimplemented in five places with three definitions of "product", so the sitemap listed redirecting and orphaned duplicate URLs (Ahrefs audit, #2452). The shared namespace replaced them.

**Resolution** (`apps/web/src/app/[orgSlug]/[slug]/page.tsx` calls `GET /v1/orgs/:org/resolve/:slug`, a discriminated `{ kind: "product" | "source" }` payload, `apps/api/src/routes/products.ts`):

| Path                    | Resolves to                   | Action                        |
| ----------------------- | ----------------------------- | ----------------------------- |
| `/[org]/[slug]`         | product, org has 2+ products  | render product                |
| `/[org]/[slug]`         | product, org has fewer than 2 | 308 → `/[org]`                |
| `/[org]/[slug]`         | source                        | render source                 |
| `/[org]/[slug]`         | nothing                       | 404                           |
| `/[org]/product/[slug]` | (any)                         | 308 → where the bare URL ends |
| `/sources/[id]`         | source with an org            | 308 → `/[org]/[sourceSlug]`   |
| `/sources/[id]`         | source with no org (rare)     | render source                 |

The `/sources/[id]` sub-tabs (`/changelog`, `/highlights`) redirect the same way, keeping a changelog deep-link's `path` / `offset`.

- **Slug invariant (API):** product create and adopt return 409 `conflict` when a source in the org holds the slug (adopt also checks every slug it would move in). Source rename returns 409 when a product holds the new slug. Generated source slugs (source create, on-demand lookups, video and App Store materialization) step around a product's slug with a `-releases` suffix; the well-known materializer shares one used-slug set across both kinds. Helpers: `isSlugHeldByProduct` / `isSlugHeldBySource` in `@releases/queries/entities`. To wrap a source into a same-name product, rename the source to `<slug>-releases` first, then create the product.
- **Single-product collapse:** an org with fewer than two **visible** products (at least one visible source, `PRODUCT_HAS_VISIBLE_SOURCE` in `@releases/queries/orgs`) has no product URLs. The org page (`collapsesToOrg` in `apps/web/src/app/[orgSlug]/_lib/org-data.ts`) and the sitemap count the same set, so they agree on which URLs exist.
- **Sitemap:** `apps/web/src/lib/sitemap-entries.ts` lists products (minus collapsed orgs) at the bare URL. Only the selected dataset pilot source histories are listed alongside products. No per-state routing.
- **Index bar:** an org is indexable only when it has a generated overview and at least `ORG_INDEX_MIN_RELEASES` releases (`orgMeetsIndexBar` in `apps/web/src/lib/index-policy.ts`). Below the bar, the org and product pages render `noindex, follow` and stay out of the sitemap. A product page also needs `PRODUCT_INDEX_MIN_RELEASES` releases of its own (`productMeetsIndexBar`); `GET /v1/sitemap` carries each org's `releaseCount` and `hasOverview`, and each product's `releaseCount`, so the sitemap and the pages apply the same rule. The org landing page leads with the org overview (a compact `OverviewView`, clamped behind "Show more" with the full text in the HTML), so the `/{org}/overview` tab is always `noindex, follow` and not sitemapped. Except for the dataset pilot below, source pages (including `/sources/:id`), their `/highlights` and `/changelog` views, and the `/{org}/sources` tab are `noindex, follow` and never sitemapped: sources are inputs to the org and product views, and stay reachable through links, the API, MCP, and the `.md` / `.json` / `.atom` formats.
- **Seam:** `apps/web/src/lib/links.ts` builds paths for the web component tree. Server-rendered markdown/XML (`packages/rendering/src/formatters.ts`) builds the same bare URLs independently.
- **Machine format routes stay at `/product/`:** `/api/format/[orgSlug]/product/[productSlug]` (and the matching `Sidebar formatPath`) are download surfaces, intentionally not moved.
- **Reserved nested slugs** (`@buildinternet/releases-core/reserved-slugs`) keep any product or source slug off a static second-segment route (`product`, `products`, `playbook`, `fetch-log`, `admin`, …).

## Changelog range API (Context7-style slicing)

`GET /v1/sources/:slug/changelog` accepts `?offset=<chars>` plus one of `?limit=<chars>` (char mode) or `?tokens=<n>` (token mode, cl100k*base via `js-tiktoken/lite`). Slicing is heading-aware — start snaps forward to the next `##` heading (offset=0 preserved so preamble is kept). In char mode, end snaps to the \_last* heading inside `(start, start+limit]`, overshooting to the next heading when a single section is bigger than `limit`. In token mode, we walk forward section-by-section and stop at the last heading that keeps the slice ≤ `tokens`, with the same overshoot rule. `tokens` takes precedence over `limit` when both are passed.

Recommended brackets: 2000/5000/10000/20000 tokens. The response always includes `offset`, `limit`, `nextOffset`, `totalChars`, `totalTokens`; token-mode responses also include `tokens` (requested budget) and `sliceTokens` (actual encoded count). `totalTokens` is cached in the `source_changelog_files.tokens` column on upsert — the route falls back to a size-capped live encode for rows that predate the column (the cap lives in `@buildinternet/releases-core/tokens#countTokensSafe` (source at `packages/core/src/tokens.ts`), currently 256KB → chars/4 fallback above that to bound request latency).

**Consequence:** files over 256KB carry an approximated `totalTokens` (not an exact cl100k_base count); `sliceTokens` stays exact because slicer chunks always fit under the cap. Chain successive calls via `nextOffset` to reconstruct the file exactly. With no range params the full file is returned (back-compat).

Shared slicer + response builder: `@buildinternet/releases-core/changelog-slice#sliceChangelog`/`#buildChangelogResponse` (source at `packages/core/src/changelog-slice.ts`) — used by `apps/api/src/routes/sources.ts`. Exposed over MCP as part of `get_catalog_entry` for source-kind entries (`apps/mcp/src/tools.ts`; pass `include_changelog: true` or any `changelog_path` / `changelog_offset` / `changelog_limit` / `changelog_tokens` param) and over the OSS CLI as `releases admin source changelog <slug> [--offset N] [--limit N | --tokens N] [--json]`. The web changelog tab fetches only the first 40k chars on tab nav and lazy-loads subsequent chunks via `apps/web/src/components/changelog-stream.tsx`.

## GitHub CHANGELOG file ingestion

For `github` sources, the canonical `CHANGELOG.md` (or `CHANGES.md` / `HISTORY.md` / `RELEASES.md` / `NEWS.md`) is fetched alongside tagged releases and stored in the `source_changelog_files` table (single row per source in v1 — monorepo package CHANGELOGs are deferred to v2). The fetch uses one `GET /repos/{owner}/{repo}/contents/` root listing followed by one `raw.githubusercontent.com` request, caps content at 1MB, and refresh piggybacks on every GitHub fetch — the upsert short-circuits on `contentHash` so unchanged files only touch `fetchedAt`.

Refresh runs in `apps/api/src/cron/poll-fetch.ts#refreshChangelogFile` on every GitHub fetch (cron or ad-hoc via `POST /v1/sources/:slug/fetch`). Shared filename list + source of truth: `packages/adapters/src/github.ts#fetchChangelogFile`. The web surfaces the file in a "Changelog" tab on the source detail page via `GET /v1/sources/:slug/changelog`. Refresh also runs the chunk embedding pipeline (`packages/search/src/embed-changelog-pipeline.ts` → `chunkChangelog` → diff → embed only changed chunks → upsert to `CHANGELOG_CHUNKS_INDEX`) and reconciles the `source_changelog_chunks` table in the same pass so semantic search stays in sync with the file content.

## Indexed release dataset pilot

Fifteen explicitly selected source histories gain a visible dataset description and distinct `CollectionPage` / `Dataset` JSON-LD nodes. The original cohort is Claude Code, OpenAI Codex, and Next.js. The expanded cohort adds OpenAI API, ChatGPT, and model release notes; xAI's Grok API, Grok, and Grok Build histories; Cloudflare's Application Performance, Application Security, Cloudflare One, Core Platform, and Developer Platform changelogs; and Vercel's platform changelog. SpaceX has no indexed organization/source in this cohort; it is not treated as an alias for xAI. The initial defaults live in `packages/core-internal/src/source-dataset.ts`, keyed by stable source IDs so renaming a source retains its selection. Operators can expand or override this cohort at `/admin/datasets`. Only selected public histories may be indexed and submitted in `sitemap-orgs.xml`, subject to the existing org index bar; hidden and on-demand sources stay excluded. Their highlights/changelog tabs and individual release pages retain the existing indexing policy.

The admin screen supports search, pagination, per-source Default/Enabled/Disabled selection, optional custom name (1–200 characters) and description (50–5000 characters), and reset to defaults. Overrides live in `source.metadata.dataset`; absent/null inherits defaults, while `{ "enabled": false }` explicitly disables a default pilot. Blank copy inherits the shared defaults. `GET /v1/admin/datasets` reports effective copy and eligibility blocks; writes use the existing source metadata PATCH endpoint and require admin scope, including raw metadata replacements. Enabling a source cannot override visibility or the org index bar. Key-level writes preserve concurrent fetch metadata. A save invalidates the source history and sibling tabs plus `/sitemap-orgs.xml`; the sitemap API is private/no-store to prevent upstream HTTP caching from retaining an old selection. This requires no migration or environment changes.

The card sits above the source tabs, with the stable-release count beside a short description. Its “About the data” disclosure holds attribution, original source, paginated JSON, source API, methodology, and coverage details. The count comes from REST source detail when available and excludes prereleases, so it is labeled “stable releases,” not the total number of indexed records. The graph credits Release Notes Index as the assembled dataset's creator and publisher, marks its public access with `isAccessibleForFree`, and links upstream via `isBasedOn`. The dataset and original software/source entity have separate identities.

The pilot follows [Google's dataset guidelines](https://developers.google.com/search/docs/appearance/structured-data/dataset#sitemap): descriptive unique names, 50–5000-character descriptions matching visible copy, canonical landing pages in the sitemap advertised by robots.txt, and provenance for derived data. Dataset markup is emitted only on the main history page, not on listings or the highlights/changelog tabs, so no duplicate dataset description needs `sameAs`. JSON access returns pages, not a complete bulk export. Coverage may be incomplete. Software versions, publication dates, and fetch/poll timestamps are not dataset revisions or modification dates, so no dataset `version`, `temporalCoverage`, `dateModified`, download distribution, or content license is inferred. After deployment, validate the public pages with Google's Rich Results Test and Search Console URL Inspection, then monitor indexing and Dataset Search discovery; local checks do not establish Google eligibility or ranking impact.

## Docs pages (`/docs`)

The docs are MDX in `apps/web/src/content/docs/`, compiled by Fumadocs (`fumadocs-mdx` + `fumadocs-core`, content layer only; the layout, sidebar and markdown components are ours). Config is `apps/web/source.config.ts`; the generated `.source/` index is gitignored and rebuilt on install (`postinstall`), `next dev` and `next build`.

- **Add a page:** create `<slug>.mdx` with `title` / `description` frontmatter and list it in `src/content/docs/meta.json`. No route file. `meta.json` uses Fumadocs' convention: `---Section---` separators, then page paths (`index`, `./cli/browsing`).
- **Frontmatter extras:** `label` (shorter sidebar / llms.txt text), `adminOnly` (dev-only page), `og` (a custom Open Graph card served at `/api/og/docs/<slug>`; other pages use the site card).
- **Components:** use them directly, e.g. `<SkillsInstall />`. The map is `src/components/docs/mdx-components.tsx`. Wrap dev-only content in `<AdminOnly>…</AdminOnly>` (each tag on its own line).
- **Rendering:** two route trees sharing `components/docs/doc-page-body.tsx` — `app/docs/(guides)/[[...slug]]` (main sidebar + "On this page" rail) and `app/docs/api/reference/[[...slug]]` (the API reference area, below) — both through the same remark/rehype stack as other markdown (`source.config.ts` replaces Fumadocs' default plugins).
- **Agent markdown** (`/docs/<slug>.md`, `llms.txt`, `llms-full.txt`, Copy page) reads the `.mdx` source from disk via `@/lib/docs` + `@/lib/docs-manifest` (no MDX compiler, so it works under `bun test`). `mdxToMarkdown` drops `<AdminOnly>` blocks outside dev and swaps standalone components for `COMPONENT_MARKDOWN_FALLBACKS` (components without one are dropped). Frontmatter extras are one zod schema (`src/lib/docs-schema.ts`) shared by the compiler and the disk reader, and `docs.test.ts` fails if any page's markdown export still contains JSX.
- **API reference** (`/docs/api/reference/**`) is its own area: its own layout and sidebar (an Overview plus endpoints in collapsible groups with method badges, wider column, no TOC rail); the main sidebar links only its landing page (`guidesNavEntries` / `apiReferenceEntries` in `docs-manifest`). All of it is generated: `bun run docs:openapi` (`scripts/generate-openapi-docs.ts`) builds the production `/v1/openapi.json` in-process (public operations only), snapshots it minified to `src/content/openapi.json`, writes one page per endpoint at `api/reference/<group>/<endpoint>.mdx` (each just `<APIPage operations="<operationId>,…" />`; dual-registered routes sharing a summary share a page) plus the `api/reference.mdx` landing page, and splices the `---API Reference---` section into `meta.json`. `GROUPS` places every spec tag and `LABELS` holds short sidebar labels (the script fails on an unplaced tag or an over-long label); CI fails on any drift, and the generated files are `linguist-generated`. `<APIPage>` renders `fumadocs-openapi`'s `createOpenAPIPage` (params, schemas, code samples, "try it" playground) with only that page's operations; its `.md` fallback is `apiPageMarkdown` (`src/lib/openapi-spec.ts`). fumadocs-ui is installed only as its peer: no fumadocs-ui layout, theme or base CSS is imported — `globals.css` registers the classes via the two `@import`ed presets, maps the `--color-fd-*` tokens onto the stone palette, and scopes border/code-block styles to `.api-reference` (plus `.bg-fd-background` for the portaled playground).

## Open Graph images

Next.js's `opengraph-image.tsx` file convention (one per route segment, cascading). Shared template + helpers live in `apps/web/src/lib/og.tsx` (renders via `next/og`'s `ImageResponse`) with pure helpers carved into `apps/web/src/lib/og-helpers.ts` so they're unit-testable without the Next runtime.

`renderOgImage` picks the bleed variant (blurred hero + dark overlay) when `heroImage` is a non-null data URI, else the text-only card; `renderOgImageSplit` is exported but currently unused (kept as a ready template for future variants). `resolveHeroImage` fetches candidate media, rejects tiny thumbnails via URL markers + content-type/size bounds (`isJunkMediaUrl` + `isHeroImageResponse`), and returns a base64 data URI. `resolveAvatarUrl` prefers `org.avatarUrl` and falls back to `github.com/{handle}.png` (redirect resolved server-side for Satori).

Dynamic routes carry `revalidate = 86400` so first-render cost amortizes across 24h of CDN hits; static routes (`/`, `/docs/*`) render at build. Tests in `apps/web/src/lib/og-helpers.test.ts`.

## ISR revalidation

Org, source, product and release pages are statically rendered. **Freshness comes from an ingest-time ping, not from the clock.** `notifyWebRevalidate` (`apps/api/src/lib/web-revalidate.ts`), fire-and-forget, POSTs the affected `{ orgSlug, sourceSlug?, productSlug? }` to web's `POST /api/revalidate`.

It is wired at **both** post-insert effect sites, which are separate code paths: `runBatchIngestEffects` (batch route + scrape persister) and the inline effects block in `cron/poll-fetch.ts` (the workflow path, which does not call `runBatchIngestEffects`). Wiring only the first leaves the ping firing for manual fetches alone — the workflow is the dominant ingest driver.

An overview write is not an ingest. `revalidateOrgOverviewHtml` (`apps/api/src/lib/web-revalidate.ts`) pings `/{org}` and `/{org}/overview` after `upsertOrgOverview` — from `regenerateOverviewChunk` (the overview-regen workflow step) and from `POST /v1/orgs/:slug/overview`. Those HTML pages are on-demand ISR for 24h and their overview fetch sits in the Next data cache for the same window. The API overview route is only edge-cached for about 60s (`cacheControl(60)`), and the `.md` twins are dynamic route handlers, so without this ping the HTML keeps the previous overview after a regen. There is no KV cache of the overview body.

The credentials reach `fetchOne` through `buildFetchOneEnv` (`apps/api/src/workflows/_fetch-env.ts`), an exhaustive projection guarded by `CriticalFetchKeys`. **Any binding whose absence is indistinguishable from the feature being switched off must be listed there** — the now-removed `INDEXNOW_KEY` was not, and that ping was a silent no-op on the workflow path from the day it shipped (#2201). The route's whole contract (bearer auth, body validation, path derivation) lives in `apps/web/src/lib/revalidate-request.ts` so it is testable without `next/cache`; the route module only injects `revalidatePath` and the secret.

`export const revalidate = 86400` on those pages is the **backstop for a dropped ping**, not the mechanism. Time-based ISR fits this content badly: the long tail of org pages is low-traffic enough that a short window regenerates pages nothing changed on (writes ≈ requests), while a long one would leave fresh releases invisible. Windows and the shared default live in `apps/web/src/lib/isr.ts`.

**Auth is a channel credential, not a per-feature one.** `RELEASES_SERVICE_KEY` (Vercel) / `WEB_SERVICE_KEY` (Secrets Store) authenticates first-party backend callers of web's internal endpoints — the API-worker → web direction, mirroring `RELEASES_PROXY_KEY` on the way in. `/api/revalidate` opened that trust boundary but does not own it: the next internal endpoint reuses the same key via `verifyServiceKey` (`apps/web/src/lib/service-auth.ts`) rather than minting its own secret. It is deliberately NOT the root `RELEASES_API_KEY` — a leak should mean "someone can bust caches", not "someone is API root". The corollary is that everything behind this key shares a blast radius, so an endpoint that can do materially more damage than cache invalidation is a reason to revisit the boundary rather than quietly widen it.

Why it needs auth at all: `revalidatePath` marks entries stale and regeneration happens on the next request, so an open endpoint is a lever that converts a cheap POST into unbounded ISR writes — either by evict-then-request, or just by evicting and letting existing crawler traffic pay for the re-render. That is the exact line item this design exists to shrink.

`notifyWebRevalidate` skips on no-secret / zero-rows / hidden source / no org, but **not** on `discovery === "on_demand"` — that gate existed to keep low-signal pages out of search indexes, which says nothing about whether cached HTML is stale.

**Non-source pages use a generalized sibling, `notifyWebRevalidatePaths` (#2331).** The homepage "Weekly digests" reel, each collection's latest-digest hero, and the `/collections` index (it shows per-row digest recency) aren't source-shaped, so they can't be derived from `{ orgSlug, sourceSlug, productSlug }`. After the weekly-digest generation writes at least one digest, `pingAfterDigests` (`apps/api/src/cron/collection-summaries.ts`) sends one ping listing `/`, `/collections`, and `/collections/<slug>` for each collection that got a digest. It then sends the digest pages themselves as a separate ping: each collection's digest index (`/collections/<slug>/digest`, which lists every digest) and each written week (`/collections/<slug>/digest/<YYYY-MM-DD>` plus its `/replay` page, already cached when a digest is regenerated with `force`), chunked to 50 paths. Keeping them separate means a web deploy that predates the digest paths rejects only the second ping. A run with zero digests sends none. The live path (`CollectionSummariesWorkflow.runWeeklyDigests`, wrapped in its own `step.do` so a workflow replay can't double-send), the inline `runCollectionWeeklyDigests` fallback, and the admin `POST /v1/workflows/backfill-weekly-digests` route all call the same helper. Web's route accepts this as a `{ paths: string[] }` body, validated against a path allowlist (`/`, one- and two-segment slug paths, and the three digest page shapes) and capped at 50 entries, alongside the unchanged `{ orgSlug, ... }` shape.

> **The trap this replaced.** A route's regeneration period is the MIN of its `export const revalidate` and every fetch revalidate in its render tree, **layouts included**. A `next: { revalidate: 60 }` on the site-notice fetch — reached from the root layout — capped every route in the app at 60s for three weeks, silently overriding #2004's 900s bump; a second instance (`revalidate: 3600` on the header's GitHub star count) capped it at an hour. Nothing breaks at runtime; the only symptom is the Vercel ISR-write line item, which reached ~49% of the bill. `apps/web/src/lib/isr.test.ts` walks the import graph from `app/layout.tsx` and fails if anything reachable from it caches below the floor.

## Header search

The lg+ header field is a GitHub-style typeahead (`HeaderTypeahead`): typing stays on the current page and opens a results dropdown (`GET /api/search`). Enter (or the leading "Search all results" row) goes to `/search?q=`; a highlighted/clicked hit goes to that entity. The dropdown shows a quiet loading / empty row while the request is in flight or returns no entity hits; catalog sources are labeled Source, not Product. The previous first-keystroke `router.push("/search")` remounted a second input mid-composition (header box and page box out of sync). On `/search` the header field is replaced by the compact Search trigger so only the page `SearchBar` is editable; ⌘K focuses whichever `input[name="q"]` is mounted. Helpers + the no-navigate-on-keystroke contract: `apps/web/src/lib/search-typeahead.ts`.

## On-demand lookup field in search responses

`GET /v1/search` (lexical + hybrid) and the MCP `search` tool include a `lookup` field when the query parses as a `{org}/{repo}` GitHub coordinate **and** the in-DB search returned zero hits (no orgs, no catalog entries, no release/changelog-chunk hits). When either condition fails, the route skips the lookup call and `lookup` is `null`. Shape:

```ts
lookup: {
  status: "indexed" | "existing" | "empty" | "not_found" | "deferred";
  source?: { id, slug, name, url, discovery };
  releases?: Release[];        // inline preview; present on indexed / existing
  relatedOrg: {                // "did you mean" rail; null when org is unknown
    org: { id, slug, name };
    sources: Source[];         // top-5 sibling sources by recent activity
  } | null;
} | null
```

`lookup` is `null` when the query was not coordinate-shaped or when existing search hits were found. Web rendering of this field (source card + inline releases + relatedOrg rail) is a follow-up to issue #611.

## Org overviews

AI-generated knowledge pages (`knowledge_pages` table, scope `org`) summarize recent changelog activity into themed sections. Generation prompt + word target (~120-250, hard ceiling 300) lives in the API worker (`apps/api/src/routes/overview.ts`; the `regenerating-overviews` skill handles the generation side). Surfaces: `releases admin org get` prints a preview + generated-at, `releases org overview <slug>` (public, no auth) prints the full body, MCP exposes both preview and full body through a single `get_organization` tool — the default response shows a preview and callers pass `include_overview: true` to inline the full briefing. Staleness threshold is `OVERVIEW_STALE_DAYS = 30` from `@buildinternet/releases-core/overview`; past the threshold every surface still shows the overview but adds a `⚠ older than 30 days` warning. The web's `OverviewView` strips a leading `# Heading` defensively in case the model violates the no-headings rule.

**Automated regeneration (#1706, #1895).** `OverviewRegenWorkflow` (`apps/api/src/workflows/overview-regen.ts`) regenerates overviews on a daily `0 8 * * *` cron (08:00 UTC), self-gated on the `overview-regen-enabled` flag; it generates via the shared OpenRouter `SUMMARIZE_MODEL` lane (Anthropic Haiku fallback) and upserts through `upsertOrgOverview`. The cron fires daily but each org's _effective cadence_ is decided per-org by `fetchOverviewCandidates` (`packages/core-internal/src/overview-eligibility.ts`):

- **default tier** — eligible once the overview is ≥7 days old with ≥1 new release;
- **velocity fast tier** — orgs that shipped ≥15 releases since their last overview (tunable via the `OVERVIEW_FAST_MIN_RELEASES` / `OVERVIEW_FAST_CADENCE_DAYS` wrangler vars) requalify after only 2 days;
- **manual override** — `organizations.overview_cadence_days` (set via `PATCH /v1/orgs/:slug { overviewCadenceDays: n | null }`, `null` = automatic) pins a fixed cadence in either direction and beats both tiers: dial a hot org down to 1–2 days, or pin a bursty org (an SDK vendor whose one publish event fans out dozens of releases) to 14 so the velocity tier never accelerates it.

Orgs must have `auto_generate_content = 1`, `discovery != 'on_demand'`, and ≥1 active unpaused source. `POST /v1/workflows/overview-regen` (admin) triggers a run unconditionally — an explicit `orgs` list bypasses the cadence gates entirely (the operator is the gate; only `recentReleaseCount > 0` still applies). The body must name `orgs` or pass `all: true`; `{}` is rejected so it cannot start a full sweep. The daily cron does not use this route. `POST /v1/workflows/overview-regen/terminate/:instanceId` stops a running instance. A successful write also revalidates the org HTML pages (see ISR revalidation above).

**Planning manifest (#715).** `GET /v1/admin/overviews` (admin-only) returns a paginated, sortable list of every org with the freshness signals an orchestrator needs to plan a maintenance sweep — `overviewUpdatedAt`, `lastContributingReleaseAt`, `orgLastActivity`, and crucially `releasesSinceOverview` (the count of releases shipped since the overview was generated). Each row carries a `staleness` of `missing | behind | fresh`. Filters: `staleDays=N` (include `behind` rows whose overview is at least N days old), `missing=true` (include rows with no overview at all), `hasActivity=true` (drop orgs with zero recent releases). With `format=plan`, each row also gets `action` (`missing | refresh | skip`) and `needsFetch` (true when active sources exist but ingest is lagging — the threshold is 7 days without a release). The `?check=true` query on `/v1/orgs/:slug/overview/inputs` returns a lightweight pre-flight payload (`{orgSlug, selected, totalAvailable, hasExistingContent, wouldRegenerate, windowDays}`) so an orchestrator can decide whether to dispatch without paying for the full release-content + media hydration.

## Category metadata overlay

The fixed `CATEGORIES` taxonomy (`packages/core/src/categories.ts`) stays the source of truth for valid slugs — adding one is still a code change. The optional `categories` table (`packages/core/src/schema.ts`, migration `20260511000000_categories_metadata.sql`) overlays editable presentation on top: per-slug `name` override (else `categoryDisplayName(slug)` runs the title-casing), `description` (the byline on `/categories/<slug>` and `/categories` list), and `aliases` (JSON string array of alternative slugs that redirect to the canonical row). A category with no customization has no row in the table.

Read surface:

- `GET /v1/categories` — every canonical slug, with `aliases`, `description`, counts. Missing rows fall through to defaults.
- `GET /v1/categories/:slug` — canonical only renders detail; alias input returns `301 Moved Permanently` to the canonical URL. `GET /v1/categories/:slug/releases` resolves alias internally (no redirect on the feed endpoint to avoid breaking cursor pagination).

Write surface (admin-only, gated by `publicReadRoutes` → `publicReadAuthMiddleware`'s SAFE_METHODS check):

- `PATCH /v1/categories/:slug` — upserts `name`, `description`, and/or `aliases`. Each alias is validated against `CATEGORY_ALIAS_RE`, can't shadow a canonical slug, and can't already be claimed by another row (cross-row uniqueness is enforced in the handler; SQL stores aliases as JSON so there's no unique index).

Write-path alias resolution: `POST/PATCH /v1/orgs` and `POST/PATCH /v1/products` call `resolveCategoryInput()` (in `packages/core-internal/src/category-alias.ts`) on the body's `category` field, so `"e-commerce"` lands in `organizations.category` / `products.category` as `"commerce"`. The helper composes `loadAliasMap()` (one `SELECT slug, aliases FROM categories`) with the pure `resolveCategorySlug()` core helper.

Web: `/categories/[slug]/page.tsx` re-bounces the browser when the API's response `slug` differs from the URL slug — fetch follows the API's 301 transparently, so an alias landing surfaces as `detail.slug !== slug` and the handler calls Next's `redirect()`.

## Collections

Curated, named groups of orgs that drive a "playlist" page (e.g. `/collections/frontier-ai-labs`). Independent of the fixed `category` taxonomy, so a collection can mix orgs across categories or surface a tighter subset than any category covers. Schema is two tables: `collections` (slug-keyed) and `collection_members` (`collection_id`, `org_id`, `position`).

Read surface:

- `GET /v1/collections` — list with member counts.
- `GET /v1/collections/:slug` — detail, member orgs joined through `organizations_public` so hidden/`on_demand` orgs don't leak.
- `GET /v1/collections/:slug/releases` — interleaved cross-org feed. Cursor shape and ordering match `/v1/orgs/:slug/releases`, so the same web cursor parser drives both surfaces.

Write surface (admin-only, gated by `publicReadAuthMiddleware`'s SAFE_METHODS check via the `publicReadRoutes` allowlist):

- `POST /v1/collections`, `PATCH /v1/collections/:slug`, `DELETE /v1/collections/:slug` — CRUD on the collection itself. Slug rename is allowed via PATCH.
- `PUT /v1/collections/:slug/members` — replace membership atomically (delete + insert; D1 has no transaction primitive). The handler resolves every member in at most two `IN` queries (one for `org_…` ids, one for slugs) before touching the join table. Position defaults to array index, so order = order.
- `POST /v1/collections/:slug/members`, `DELETE /v1/collections/:slug/members/:org` — single-member add/remove. `:org` accepts either an `org_…` id or a slug.

Web: `apps/web/src/app/collections/[slug]/page.tsx` renders the header + member chips, then `CollectionTimeline` for the paginated feed. Each row carries an `org` discriminator the byline uses to label which lab a release came from.

Seed model: the first collection (`frontier-ai-labs`) is created via migration (`20260507000003_seed_frontier_ai_labs.sql`); the CLI admin commands are the layer above the write API. Membership is intentionally curated — orgs onboarded later are not retroactively added to existing collections.

### Daily summaries

A brief per-(collection, Eastern-Time day) rollup — a headline `title`, a one-line `summary`, and bullet `takeaways` — generated together in a single cheap text-model pass and rendered as a header above each day's group in the collection timeline. The artifact mirrors release-level title/summary, scoped to a day instead of a single release.

- **Storage:** dedicated `collection_daily_summaries` table (`id`, `collection_id`, `summary_date` `YYYY-MM-DD` ET, `title`, `summary`, `takeaways` JSON, `release_count`, `model_id`, timestamps), `UNIQUE(collection_id, summary_date)` for idempotent upsert. Per-collection `collections.daily_summary_enabled` (default `true`) gates generation. Not `knowledge_pages` — those are one living page per entity; these are many short date-keyed rows.
- **Day boundary:** Eastern Time, via `etDayKey` / `etDayBoundsUtc` / `addDaysToDateKey` from `@buildinternet/releases-core/dates` (DST-aware). The day window's releases are read through the same visible-views the feed uses (`releasesVisible`/`sourcesActive`/…), so a summary covers exactly what the timeline shows (suppressed/coverage rows excluded).
- **Generation:** nightly cron (`apps/api/src/cron/collection-summaries.ts`, tick `15 6 * * *`) over **closed** ET days only, gated by `CRON_ENABLED`, with a bounded catch-up (`COLLECTION_SUMMARY_CATCHUP_DAYS`). Skips a day with 0 releases (no row, no AI call); per-collection try/catch. The model resolves through the **shared summarization lane** (`resolveCollectionSummaryModel` reuses the release summarizer's `SUMMARIZE_MODEL` var + its Anthropic Haiku fallback, governed by the `openrouter-enabled` Flagship switch — only the `generationName` trace tag differs, so the two lanes stay separable in usage/cost without a per-feature model var). The prompt/parser live in `packages/ai/src/collection-summary.ts` (tagged `<title>`/`<summary>`/`<takeaways>` output).
- **API:** `GET /v1/collections/:slug/daily-summaries?from=&to=` returns the rows for an inclusive ET range (defaults applied), newest first; additive to the unchanged releases feed. On-demand/dry-run regeneration via the admin-gated `POST /v1/workflows/collection-summaries { collectionId?, date?, dryRun? }`.
- **Forward-only at launch** — no historical backfill in v1 (a backfill workflow can reuse the same generator later).

### Weekly digest routes

Weekly digests generate for every collection with `weekly_digest_enabled` on, and that is the default for new collections. The default is applied app-side (drizzle `$defaultFn` on insert in `packages/core/src/schema.ts`); the column's DDL `DEFAULT` stays 0 because SQLite can't change a default without rebuilding `collections`, so a raw-SQL insert that omits the column gets 0. Turn a collection off with `PATCH /v1/collections/:slug { weeklyDigestEnabled: false }`.

Weekly collection digests are read over three REST routes and one GraphQL field:

- `GET /v1/collections/:slug/digests` lists digests newest-first, cursor-paginated, without `body`/`releaseIds`.
- `GET /v1/collections/:slug/digests/:weekStart` returns one week's full row (`CollectionWeeklyDigestDetail`).
- `GET /v1/collections/:slug/digests/latest` returns the same body for the newest week, 404 when the collection has none. It is registered before `:weekStart`, and the collection page fetches it in parallel with the list for its latest-digest hero.
- GraphQL `latestWeeklyDigests` returns every collection's digest for the newest digested week, for the homepage reel.

Both detail routes build their body with `buildCollectionWeeklyDigestDetail` (`apps/api/src/queries/collection-summaries.ts`). It keeps the flat `releases[]` (every still-resolvable id in `releaseIds`) and hydrates each parsed `sections[]` entry with its cited `releases` through `hydrateDigestSections`, the same helper the GraphQL reel uses. Ids that no longer resolve are dropped from both lists, so web reads `section.releases` directly and never rebuilds an id lookup.

## Media handling

At ingest time, `normalizeMediaUrl()` in `packages/rendering/src/media-url.ts` rewrites Next.js/Vercel image-optimizer proxy URLs (`/_next/image?url=...`, including Next `basePath` variants) to the underlying CDN asset — those proxy endpoints 404 for off-origin fetchers, so the raw `url` query param is extracted and stored instead.

**Ingest-time R2 mirroring (#1177)** runs whenever the `MEDIA` bucket binding is bound (always in prod). The two fresh-media ingest paths — the cron `poll-fetch` insert and the `/releases/batch` endpoint — run a media pre-pass:

1. `filterJunkMedia` (`@releases/rendering/media-filter`) drops chrome by URL: favicons, gravatar/`?s=NN` avatar thumbnails, `/avatar/` crops, and `data:` URIs. It's shared with the OG hero-image picker (`apps/web/src/lib/og-helpers.ts` delegates to it) so the two marker lists can't drift.
2. `processMediaForR2` (`apps/api/src/lib/media/media-ingest.ts`) fetches each survivor, gates on a `Content-Type` of `image/*` and a byte size in `[1 KB, 8 MB]` (the floor catches tracking pixels / spacers the URL heuristic misses), content-hash-keys it (`releases/{sha256}.{ext}`), `put`s it to the `released-media` bucket, registers a `media_assets` row, and stamps `r2Key` on the stored `media[]` item. Read paths resolve `r2Key → r2Url` via `resolveR2Url` (already wired in `parseReleaseMedia`). Content-hash keying gives free dedup against `media_assets`' `UNIQUE(content_hash)`/`UNIQUE(r2_key)`.

The pass is **bounded** (per-release + per-fire caps, a per-image `AbortController` timeout, limited concurrency) and **fail-open**: any fetch error, timeout, non-image response, out-of-range size, or `put`/registry error leaves the original third-party URL in place. The `r2Key` is stamped immediately after a successful `put`, so a registry-write failure can't strip the user-facing same-origin URL. An unbound `MEDIA` bucket stores third-party URLs verbatim; backfill of pre-existing rows is a follow-up.

On the read side, both Cloudflare-transform gates in `apps/web/src/lib/media.ts` route **only same-origin** (R2-hosted) sources through a transform, via the shared `isSameOrigin` helper: `releaseThumbUrl` (the `/cdn-cgi/image/` width transform) and `shouldRenderAsVideo` (which decides whether a GIF is served as a `/cdn-cgi/media/` MP4). A third-party / not-yet-mirrored image passes through untransformed; a third-party GIF renders as a plain `<img>` until ingest mirrors it. This matters because **Image and Media Transformations share one zone "Sources" list** — gating both to same-origin lets that list stay scoped to "Specified origins" (no open cross-origin resize/transcode proxy): un-uploaded media renders jagged-but-never-broken rather than 403ing.

The `released-media` R2 bucket also holds org avatars (`orgs/{slug}.{ext}`, written by `scripts/upload-org-avatars.ts`) and handles ad-hoc uploads via the auth-gated `PUT /v1/media/:key` endpoint in `apps/api/src/routes/media.ts`.

`FallbackImage` / `FallbackPlainImage` in `apps/web/src/components/fallback-image.tsx` show an "Image unavailable" placeholder when a third-party URL fails to load.

### Inline hosted-video cards (#1549)

Release bodies sometimes link out to a hosted video (`[Video](https://fast.wistia.com/embed/iframe/<id>)`) that would otherwise render as an easy-to-miss text link. The cron `poll-fetch` media pre-pass scans each **new** release's body for known video-embed providers (Wistia / Loom / Vimeo / YouTube) via `detectInlineVideos` (`packages/rendering/src/video-embed.ts`), resolves a poster + title + canonical watch URL from the provider's **oEmbed** endpoint, and appends a `{ type: "video", url: <poster>, alt: <title>, linkUrl: <watchUrl> }` entry to `media[]`. From there it rides the existing `processMediaForR2` path — the poster is mirrored to `released-media` like any image, so the card serves same-origin.

This is the first case of promoting an **inline body asset** into mirrored `media[]` (today only the per-release hero lands there). It is deliberately **special-cased to video** rather than generalized to all inline images: a hosted-video embed is a low-cardinality, high-value signal, whereas inline images are numerous and noisy (icons, spacers, decorative crops) and promoting all of them would balloon `media[]` and R2 cost. Generalizing inline-image mirroring is a possible follow-up.

Fail-open and bounded: detection is pure/synchronous, oEmbed resolution has a per-call timeout and is capped at 4 videos/release, and any failure (unrecognised URL, non-ok / garbage oEmbed, missing thumbnail) yields no entry — the bare link stays exactly as today. No feature flag (read-only thumbnail + link is low-risk; mirroring already gates on the `MEDIA` binding).

The web renders these as a **read-only play-thumbnail card** (`InlineVideoCard` in `apps/web/src/app/release/[id]/release-content.tsx`) with a `PlayBadge` overlay — distinct from the click-to-play `VideoEmbed` iframe facade used by `type: "video"` _sources_. An inline iframe embed for these body-promoted videos is a deferred follow-up (CSP / third-party-JS surface). Distinct from the YouTube `type: "video"` source path, which models a whole channel as a source.

**Inline placement (in place of the body link).** The card renders **inline, replacing the original `[Video](<embed-url>)` link** rather than in the trailing `MediaGallery`. `ReleaseContent` builds its markdown components with `buildDetailComponents(media)`, which closes over the release's `media[]` and overrides the `a` renderer: a body anchor whose `href` is a recognised video-embed URL (`canonicalVideoFromUrl`, exported from `@releases/rendering/video-embed`) is matched **by canonical video id** to a `type: "video"` media item, and if one with a poster exists, the card renders there. The card's click target is the **original body href** (known-loadable), and the poster is the matched item's mirrored `r2Url`. Anything that doesn't match (no media item, no poster, a non-video link) falls open to the base `a` renderer (existing YouTube/Vimeo/Loom iframe handling + plain links). `MediaGallery` now **excludes `type: "video"` items** — they always have an inline home, so leaving them in the gallery would both duplicate the card and surface the synthesized (login-redirecting) watch URL.

**Match by id, not watch-URL string.** Matching normalizes both the body href and the media item's `linkUrl`/`url` through `canonicalVideoFromUrl`, so a row whose stored `linkUrl` predates a `watchUrl` change still matches. This matters because the Wistia `watchUrl` was corrected from `fast.wistia.com/medias/<id>` (which 302-redirects anonymous viewers to a login page) to the publicly-loadable `fast.wistia.com/embed/iframe/<id>` form. Already-backfilled rows still carry the old `medias/<id>` `linkUrl`, but they render correctly because (a) the inline card links to the body href, not the stored `linkUrl`, and (b) the poster matches by id — **no re-backfill is needed**. **Trap:** do _not_ blanket re-run `POST /v1/workflows/backfill-video` over already-carded Wistia releases — dedup is keyed on `linkUrl`, and the new embed-form key won't match the stored medias-form key, so it would append a **duplicate** video item. Correcting stored `linkUrl`s is a separate, optional data migration.

## Entity notices

A **notice** is one small curator-set note attached to an org, product, or
source — e.g. "Windsurf is now Cognition's Devin → cognition/devin". It is a
JSON sub-object stored under the `notice` key of the entity's `metadata` column
(`organizations`/`sources`/`releases` already have `metadata`; `products` gained
it for this feature). Shape (`@buildinternet/releases-core/notice` `Notice`,
validated on write by `NoticeSchema` in `@buildinternet/releases-api-types`):
`{ message, linkText?, coordinate?, href? }`, where `coordinate` is an internal
registry path (`org` / `org/slug`) and `href` is an external URL — at most one.

- **Write:** `PATCH /v1/orgs/:slug` · `/v1/products/:id` · `/v1/sources/:slug`
  with `{ notice: {...} }` to set or `{ notice: null }` to clear; the merge
  preserves all other metadata keys.
- **Read:** the org/product/source detail responses return a typed `notice`
  field (raw `metadata` is not surfaced on products).
- **Web:** `EntityNotice` renders a compact banner under the entity header.
  Curators set / edit / clear it from the org Admin tab (`/{org}/admin`), the
  product Admin page (`/{org}/{product}/admin`), and source admin menus via the
  shared `NoticeForm` (message + an Internal-coordinate vs External-URL toggle),
  which calls the `set{Org,Product,Source}NoticeAction` server actions.
- **MCP:** `get_organization` emits `Notice: <message> → <coordinate>` so an
  agent can follow the pointer.
- **No cascade:** a notice shows only on the entity it is set on. The
  "formerly X" case is two independent notices pointing at each other.

## Importance marker

`ImportanceMarker` (`apps/web/src/components/importance-marker.tsx`) is a small flame-glyph cue for a release's AI-scored `importance` (1–5, scored at ingest — see [ingest.md → Content summarization](ingest.md)), deliberately not another chip in the already-dense badge row (rollup, cluster, pre). It renders nothing below 4 — most releases score 1–3 (housekeeping/routine/notable) and a marker on every row would be noise. Score 5 ("landmark") renders a solid orange flame; score 4 ("major for this company") renders an outline amber flame — the level is encoded in stroke/fill on one glyph slot rather than a second flame, so it doesn't read like a rating widget. The accessible label (`aria-label`/`title`) carries the actual meaning; the pure `importanceMarkerCopy(importance)` helper is unit-testable without a DOM harness.

The breaking-change verdict (`releases.breaking`) is not shown on list cards. It stays on the API and MCP responses; the old "Breaking" chip was removed as noise. The release detail page still renders `migrationNotes` (explicit upgrade steps) when the body has them.

Three surfaces render it: feed cards (`apps/web/src/components/release-item.tsx`), the release detail header (`apps/web/src/app/release/[id]/page.tsx`), and the `/updates` feed (`apps/web/src/app/updates/updates-feed.tsx`).

## Fetch Log workflow drawer (dev-only)

On the dev-gated Fetch Log tab, clicking a Fetch Plan row opens a per-source ingestion-pipeline drawer: an adaptive vertical stage list (topology from `describeWorkflowStages` in `@releases/adapters/workflow-stages`) annotated with current state and last-run outcome derived from `fetch_log` + `usage_log` + `sources` via `GET /v1/status/source-workflow`. Phase 1 is derived-data only; per-stage timing instrumentation is a documented Phase 2. Spec: `docs/superpowers/specs/2026-05-31-per-source-workflow-viz-design.md`.

## Follows + personalized feed

Signed-in users can follow orgs and products; an org follow implicitly covers all of that org's products on the feed (org follow = everything under it).

**Follow state** is loaded client-side once per page visit via `FollowsProvider` (`apps/web/src/components/follows-provider.tsx`) — a single `GET /v1/me/follows` call whose result is held in React context and updated optimistically on follow/unfollow. The surface follows the same gate as the rest of the auth UI — simply whether `NEXT_PUBLIC_BETTER_AUTH_URL` is configured (`AUTH_CONFIGURED` in `apps/web/src/lib/auth-ui.ts`; the old `NEXT_PUBLIC_AUTH_UI_ENABLED` master switch has been retired, so the auth UI is no longer behind an explicit opt-in). There is no separate follows feature flag; `FollowButton` still renders nothing for signed-out visitors (the provider is null), and the `/following` page server-gates on the same auth-configured condition.

**`FollowButton`** (`apps/web/src/components/follow-button.tsx`) reads from `FollowsProvider` context, calls `POST /v1/me/follows` or `DELETE /v1/me/follows/:targetType/:targetId` on click, and applies an optimistic local toggle with a rollback on error. It appears on org and product detail pages for signed-in users.

**`/following` page** (`apps/web/src/app/following/page.tsx`) is the personalized feed: a newest-first release list (reusing the `ReleaseLatestItem` component) drawn from `GET /v1/me/feed`, with a same-page sidebar listing all current follows and offering unfollow actions. The feed is cursor-paginated and empty-stated with a prompt to follow orgs or products when the user has no follows yet.

**Follows-scoped webhooks** (`POST /v1/me/webhooks { scope: "follows" }`) are the real-time outbound sibling to the feed and digest email — one HTTPS endpoint per account, delivery filtered by the same follow graph. See [docs/webhooks.md](../webhooks.md) and the web docs at `/docs/api/webhooks`.

**Interest alerts** (`SemanticAlertsSection` on `/account/notifications`) list, create, edit, enable, disable, and delete freeform semantic alerts when `GET /v1/me/settings/notifications` returns a `semanticAlerts` array. `null` (flag off, the default) hides the section. Each row shows the latest claimed match and 7-day / 30-day counts. See [semantic-alerts.md](semantic-alerts.md).

**Account webhooks UI** (`apps/web/src/components/webhooks-panel.tsx` on `/account/webhooks`) lists self-serve subscriptions with delivery health, supports create (follows or org scope), test/pause/resume, rotate signing key, and delete. Uses the browser client in `apps/web/src/lib/webhooks.ts` (`credentials: "include"` against the API worker). Signing keys are shown once on create/rotate, matching the API contract. Org pages deep-link here via `?scope=org&org=<slug>#add-webhook` (⋯ more menu next to Follow) so the create form opens already scoped to that org.

**Workspace integrations** (`/account/integrations`) connect an Uploads account for the active workspace (owner/admin). The connected card shows the uploads workspace slug (JWT `workspace` claim). Callback is `/integrations/uploads/callback` on the web origin. See [uploads-oauth.md](uploads-oauth.md).

## Admin hub

Operator tools live under `/admin/*` inside the account settings shell (`SettingsShell` + `AccountSettingsNav`) — an **Admin** sidebar section alongside Personal / Workspace. Nav items live in `apps/web/src/lib/account-nav.ts` (same source as the rest of settings); the Admin group is only rendered when `useIsAdmin(devAdmin)` is true. Server gate is `isAdminViewer()` on `apps/web/src/app/admin/layout.tsx` (`apps/web/src/lib/server-session.ts`) — non-admins get `notFound()`. The account dropdown **Admin** link goes to `adminDefaultHref()` (first ready panel, currently Submissions). Bare `/admin` 308-redirects there so old bookmarks still land in the sidebar shell.

Panels: **Submissions** (`/admin/submissions`), **Site notice** (`/admin/site-notice`), **Status** (`/admin/status`), **API tokens** (`/admin/api-tokens`), **Test emails** (`/admin/emails`), **Models** (`/admin/models`), **Marketing classifier** (`/admin/classifier` — suppression threshold + per-source filter, see [ingest.md → Marketing classifier](ingest.md#marketing-classifier)), **Semantic alerts** (`/admin/semantic-alerts`).

**Submissions** (`/admin/submissions`) is one newest-first inbox of everything users send in: source suggestions (`recommendations`), CLI/web feedback (`feedback`), self-serve tracking requests (`organizations.tracking_requested_at`), and ownership claims (`org_claims`). It reads the read-only union route `GET /v1/admin/submissions?kind=&state=open|all&limit=`, which also returns open counts per kind. Triage buttons (triage / close / reopen / archive) reuse the existing admin `PATCH /v1/recommendations/:id` and `PATCH /v1/feedback/:id`; tracking requests and claims link to the org page. "Open" means not closed or archived, still a stub, or a pending/verified claim.

**Classifications** on Status (`/admin/status?tab=classifications`) reads `GET /v1/admin/classifications/summary` and `/recent`, defaults to ingest, and isolates a chart or API failure from the rest of the page. See [classification-analytics.md](classification-analytics.md).

**Models** (`GET`/`PUT /v1/ai/models`) lets operators pick the OpenRouter model for each cheap-call lane (summarize, extract, feed-enrich, marketing classifier) from OpenRouter's live catalog. Overrides live in `site_settings` (`ai_lane_models`); wrangler vars remain the fallback when a lane has no override. The next AI call picks up a change (isolate cache ≤30s). Empty wrangler + no override still means Anthropic Haiku fail-open.

The catalog supplements the text-only OpenRouter response with `~typesafe/jev-latest` (OpenRouter's floating Jev alias; JEV decisions), including when the remote catalog is unavailable. Its pricing/context remain unknown instead of inferred from text models. The picker offers JEV only for marketing, and the write route rejects it for text-only lanes. Marketing defaults to JEV in production/staging; a stored override still wins. Choosing a text model restores the existing text classifier, while the shared `openrouter-enabled` switch controls the Anthropic fallback.

**Test emails** lists every outbound template from `GET /v1/admin/emails/samples` and sends fabricated `[test]` previews through `POST /v1/admin/emails/test` (proxied via `/api/proxy/admin/emails/test`). Samples use static fixture data — auth templates go through `AUTH_EMAIL`, operator alerts through `SEND_EMAIL`. This is the fast path for checking footers, links, and deliverability after template edits.

**Live digest test** is separate: `POST /v1/admin/digest/test` (root-key or admin JWT) sends a real follow digest for one user with live watermark/lookback rules. Use it when validating digest content against actual follows; use `/admin/emails` when previewing the render with fixture releases.

**Semantic alerts** (`/admin/semantic-alerts`) shows sampled match rate and fail-closed counts from `GET /v1/admin/semantic-alerts/summary`, plus the Axiom queries for `ai_usage` lane `semantic-alert-match`. The same page inserts synthetic changelog rows (`POST /v1/admin/semantic-alerts/preview`, purge via `POST /v1/admin/semantic-alerts/purge`) through the real batch publish path. The dedicated `semantic-alerts-demo` org is the default preview target. Passing `userId` on that source follows the demo org for the account; purge removes the synthetic releases and leaves the follow. See [semantic-alerts.md](semantic-alerts.md).

## Manual release media edit

**Manual release media edit:** `PATCH /v1/releases/:id { media: [...] }` REPLACES a release's stored `media[]` wholesale (curator fix without re-sync); not-yet-mirrored items (no `r2Key`, not on `MEDIA_ORIGIN`) run through the ingest `processMediaForR2` mirror, gated on `env.MEDIA != null`. Cron re-fetch never clobbers this (`onConflictDoNothing` / `RELEASE_URL_UPSERT` only backfills stored-empty media). See [web.md → Media handling].

## Inline-video retrofit

**Inline-video retrofit (#1549 backfill):** `POST /v1/workflows/backfill-video { releaseId?|sourceId?|all?, limit?, dryRun? }` (admin, idempotent, no flag) re-runs `detectInlineVideos` over a stored release body, mirrors the poster, and APPENDS the `type:"video"` item to the existing `media[]` (dedup by `linkUrl`) — built on `runVideoBackfill` in `lib/media/media-backfill.ts`, sibling of `backfill-media`. See [web.md → Inline hosted-video cards](web.md).

## Org avatars

Org avatars: stored at `orgs/{slug}.{ext}` in `released-media`, served from `https://media.releases.sh/orgs/{slug}.{ext}`; pointer on `organizations.avatar_url`, writable via `PATCH /v1/orgs/:slug { avatarUrl }`. New orgs land `null` with the OG/web fallback to `github.com/{handle}.png` (#982 open). Reuse the `orgs/{slug}.{ext}` key for any new avatar-write path. See [web.md](web.md).
