# Storage portability (D1 today, Postgres as a future option)

The relational store is **Cloudflare D1 (SQLite) via Drizzle**, and that is the
only supported backend today. This doc exists because we want to keep the _option_
of running on Postgres open — for a self-hoster, an OSS fork, or the day we hit a
D1 ceiling — **without** committing to the port before there's a concrete reason to
pay for it. It maps exactly where SQLite/D1 assumptions live, records what is
already decoupled, and lays out a phased path so a future contributor doesn't have
to rediscover the seams.

> **Status:** aspirational, not in progress. Nothing here is a backend swap you can
> flip on. The near-term investment is keeping the coupling _narrow and documented_,
> which is good architecture regardless of whether Postgres ever ships.

## The one thing to internalize

The **D1 binding** is nearly fully seamed — construction goes through a single
factory and an injectable override. But the **SQLite dialect** is assumed pervasively
below that line: in the schema column modes, in ~430 raw `sql\`\`` fragments, in the
FTS5 full-text search, and in 52 hand-written SQLite migrations. Swapping backends is
therefore _not_ a driver-line change; it is a real port dominated by three of the six
seams below.

**IDs are not the hard part.** Entity primary keys are already backend-neutral
typed strings (see [Entity IDs](#entity-ids-invariant)). A future Postgres port is
dominated by FTS, raw SQL dialect, and schema builders — not by switching UUID PKs.

## Entity IDs (invariant)

**Single typed nanoid = primary key = public ID.** Registry entities use one string
identity end-to-end:

| Layer                             | Value                                                                |
| --------------------------------- | -------------------------------------------------------------------- |
| Generation                        | App code via `@buildinternet/releases-core/id` (`newReleaseId()`, …) |
| Storage                           | `TEXT` PK / FK (SQLite today; `text` on any future SQL backend)      |
| API / MCP / CLI / webhooks / URLs | Same string (`rel_…`, `src_…`, `org_…`, `prod_…`, …)                 |

Prefixes are load-bearing product surface (`getEntityType`, bare-path rules, release
URL parsing as `rel_` + 21 chars). They are not a display veneer over a second
internal key.

### Why not dual-ID (UUID PK + public nanoid)?

Blog posts often recommend dual-ID for Postgres: native `uuid` for JOINs, prefixed
nanoid for the wire. That pattern is a good fit when **Postgres is home** and
public IDs are added later.

It is a **poor prep step** for this codebase:

1. **D1 has no native UUID type.** UUID-as-`TEXT` is 36 chars; typed nanoid is often
   shorter. Dual-ID on D1 adds a second unique index + a resolve hop with no real
   storage win.
2. **Portability favors one string.** `text` PKs work identically on SQLite and
   Postgres. A dual schema (native `uuid` on PG only) is optional later, not required
   for a sane port.
3. **The public contract is already the PK.** Rewriting every FK to introduce an
   internal UUID is a platform migration, not an additive column. LocalCan-style
   "add `public_id`" only works when UUID is already the PK — the opposite of our
   starting point.
4. **Random UUID ≠ better B-trees.** UUIDv4 and nanoid are both random. Index locality
   would need time-sortable keys (UUIDv7/ULID), which leak creation time — a separate
   product decision, not a free dual-ID side effect.

**Deferred:** dual-ID as a Postgres-dialect optimization (internal `uuid`, public
typed `text` unique), only if a real PG backend ships _and_ measured join/index
pressure justifies it. Domain code and the public API keep speaking typed IDs either
way. Do **not** dual-ID the D1 schema "to prepare."

### Rules for new tables

- Public/registry entities: typed nanoid `TEXT` PK via `$defaultFn(new…Id)` from
  `packages/core/src/id.ts`. Same string on the wire.
- Internal counters / append-only telemetry may use integer autoincrement
  (`usage_log`) — those IDs are not product surface.
- Never assume integer PKs, UUID shape, or a separate `public_id` column in
  application code. Lookups stay `WHERE id = ?` (or slug/domain resolvers that
  eventually resolve to `id`).
- Better Auth / workspace tables keep their own ID conventions; they are not registry
  entities and are out of this invariant.

## Backend capability map

What a relational backend must provide for the app to run at full fidelity. Today
there is one production shape (D1). Self-host / Postgres rows are the intended
future matrix — fill them in when a second backend is real; until then they mark
degradation points honestly.

| Capability            | Production (D1)                           | Portable constant / owner                   | Self-host SQLite (future)     | Postgres (future)                                    |
| --------------------- | ----------------------------------------- | ------------------------------------------- | ----------------------------- | ---------------------------------------------------- |
| Relational driver     | `drizzle-orm/d1` via `createDb`           | `@releases/lib/db`                          | file / LiteFS + sqlite driver | `postgres-js` / `node-postgres` branch in `createDb` |
| Schema dialect        | `sqliteTable`, integer bool/ts, text json | `packages/core/src/schema.ts`               | same as D1                    | parallel `pgTable` (phase 2)                         |
| Migrations            | hand-written SQLite `.sql`                | `apps/api/migrations/`                      | same set or subset            | parallel PG set (phase 2)                            |
| Bound-param ceiling   | 100 / statement                           | `@buildinternet/releases-core/d1-limits`    | likely higher; keep chunking  | higher; raise constants                              |
| Multi-statement batch | D1 `.batch()`                             | call sites + test `ensureBatchShim`         | transaction                   | transaction analog                                   |
| Lexical full-text     | FTS5 `releases_fts` + triggers            | [Lexical search](#lexical-search-ownership) | FTS5 if available             | `tsvector` / `pg_trgm` or degrade                    |
| Semantic search       | Vectorize                                 | `packages/search`                           | optional / off                | optional / off / other vector store                  |
| Entity IDs            | typed nanoid `TEXT`                       | `@buildinternet/releases-core/id`           | same                          | same (`text`; dual-ID optional later)                |

**Orthogonal (not relational):** KV, R2, Durable Objects, Flagship, managed agents.
A self-host without those bindings degrades features; it does not change entity ID
shape. See [What is NOT in scope](#what-is-not-in-scope) and
[deploy-coupling.md](deploy-coupling.md).

## Lexical search ownership

Highest-risk portability seam (#4). Lexical search is **not** abstracted behind a
pluggable interface yet (one production impl — premature). Phase 0 discipline is
**ownership**: do not grow new `releases_fts` / `MATCH` call sites.

### Query sanitization (backend-neutral)

[`packages/core/src/fts.ts`](../../packages/core/src/fts.ts) —
`toFtsMatchQuery` / `toFtsPrefixMatchQuery`. Pure string shaping for FTS5 syntax.
Safe to keep even if the MATCH backend changes; a Postgres port may replace or
bypass these helpers behind the same call sites.

### Production `MATCH` call sites (closed set)

| File                                                                                               | Role                                                                                    |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [`packages/search/src/releases-fts.ts`](../../packages/search/src/releases-fts.ts)                 | Primary release FTS (`searchReleasesFts`) — `/v1/search` lexical + MCP `search` lexical |
| [`apps/api/src/queries/orgs.ts`](../../apps/api/src/queries/orgs.ts)                               | Org-scoped release filter (`MATCH ?` fragment)                                          |
| [`apps/api/src/queries/sources.ts`](../../apps/api/src/queries/sources.ts)                         | Source-scoped release filter (`MATCH ?` fragment)                                       |
| [`packages/search/src/hybrid-search-worker.ts`](../../packages/search/src/hybrid-search-worker.ts) | Hybrid RRF lexical leg (IDs only, then rehydrate)                                       |

Schema / sync (not query):

- `releases_fts` virtual table + INSERT/UPDATE/DELETE triggers in
  `apps/api/migrations/` (baseline).

**Rule:** new lexical behavior goes through an existing site above (extend the
helper, do not open a fifth MATCH). When a second SQL backend is real, replace
these sites with one `LexicalSearch` module (FTS5 vs `tsvector` vs empty degrade) —
that is phase 3, not a D1 rewrite today.

**Degrade path already exists in spirit:** hybrid search can run vector-only or
lexical-only when the other leg fails or is unbound. A Postgres self-host without
FTS can lean on Vectorize (if configured) or LIKE/entity match until lexical is
ported.

MCP no longer owns a separate `releases_fts MATCH` — it calls `searchReleasesFts`
from `@releases/search/releases-fts` (same filters as the API: `sources_active`,
hidden/suppressed gates, coverage visibility, kind/since/until/sourceIds).

## Current construction seam (done)

All relational-DB construction funnels through **one factory**, `createDb` in
[`packages/lib/src/db.ts`](../../packages/lib/src/db.ts) (`@releases/lib/db`):

```ts
// packages/lib/src/db.ts
export function createDb(dbOrD1: AnyD1Database | D1Db): D1Db {
  // Tests pass a pre-built handle (bun:sqlite) — pass it through untouched.
  if (dbOrD1 && typeof (dbOrD1 as { select?: unknown }).select === "function") {
    return dbOrD1 as D1Db;
  }
  return drizzle(dbOrD1 as AnyD1Database, { schema });
}
```

The established call convention, used everywhere (routes, crons, workflows, queues,
and the `SourceActor`/`OrgActor` Durable Objects):

```ts
const db = env._drizzleOverride ?? createDb(env.DB);
```

`_drizzleOverride` is the test-injection seam (a `bun:sqlite` handle) and doubles as
the natural place a future backend would branch. **This is the choke point to change
when adding a Postgres driver** — ideally the only place. Historically ~16 sites
constructed Drizzle inline (`drizzle(env.DB)`); those were converged onto `createDb`
so "swap the backend" is a one-factory change for the api worker rather than a
20-file sweep.

The factory now lives in **one place** —
[`packages/lib/src/db.ts`](../../packages/lib/src/db.ts), exported as `@releases/lib/db`.
All four consumers build through it: the three worker `db.ts` files
([`apps/api`](../../apps/api/src/db.ts),
[`apps/mcp`](../../apps/mcp/src/db.ts),
[`apps/webhooks`](../../apps/webhooks/src/db.ts)) are thin re-exports, and
[`packages/search/src/log-search.ts`](../../packages/search/src/log-search.ts)
constructs via `createDb` instead of hand-rolling `drizzle(env.DB)`. The shared factory
stays zod-free so it doesn't split `apps/mcp`'s SDK-pinned zod type graph, and it
takes drizzle's structural `AnyD1Database` (not the workers-types `D1Database` global) so
it compiles under `packages/lib`'s tsconfig. This was follow-up #1 (below), now done.

One thing that _looks_ like a gap but isn't:
[`apps/api/src/workflows/deterministic-update.ts`](../../apps/api/src/workflows/deterministic-update.ts)
already constructs through `createDb(resolveDb(env))` and passes the resulting `D1Db`
to `d1ScrapePersister`. Its `resolveDb` helper returns the **raw `D1Database` binding**
(or the test override) only so `buildStepEnv()` can forward it into a reshaped
`PollAndFetchWorkflowEnv` for the shared ingest-step helpers — not because the persister
needs a raw binding. If you grep `resolveDb` here, that's why: it's an env-forwarding
helper, not an inline-construction escape hatch.

## The six seams

```mermaid
graph TD
    subgraph EASY["Nearly decoupled"]
        S1["1 · Client / driver<br/>createDb + _drizzleOverride"]
    end
    subgraph HARD["SQLite-dialect assumptions"]
        S2["2 · Schema dialect<br/>sqliteTable, integer-bool/ts, text-json"]
        S3["3 · Migrations<br/>52 hand-written SQLite .sql"]
        S4["4 · FTS5 full-text search<br/>virtual table + 3 triggers + query builder"]
        S5["5 · Raw SQL<br/>~430 sql`` fragments, .batch(), db.all/get/run"]
        S6["6 · D1 quirk assumptions<br/>100-bound-param IN chunking"]
    end
    S1 -->|"below the factory line"| S2
    S2 --> S3
    S2 --> S5
    S5 --> S4
    S5 --> S6
```

| #   | Seam                      | Effort                  | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Client / driver**       | Easy (done)             | Single `createDb` factory in `@releases/lib/db` + `_drizzleOverride`, shared by all four consumers (`api`, `mcp`, `webhooks`, `packages/search`). A Postgres backend branches here on `drizzle-orm/postgres-js` (or `node-postgres`) — one edit, not 3–4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2   | **Schema dialect**        | Medium-large            | [`packages/core/src/schema.ts`](../../packages/core/src/schema.ts) (~36 `sqliteTable`s + 6 `sqliteView`s) plus aux schema in `apps/api/src/db/schema-*.ts` and [`packages/core-internal`](../../packages/core-internal/). SQLite-isms: `integer({ mode: "boolean" })`, `integer({ mode: "timestamp" })`, `text({ mode: "json" })`, `AUTOINCREMENT`. Postgres wants native `boolean` / `timestamptz` / `jsonb` / identity. Drizzle is multi-dialect but the `sqliteTable`/`pgTable` builders are **not shared** — this is a real port, not a config flag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 3   | **Migrations**            | Medium                  | [`apps/api/migrations/`](../../apps/api/migrations/) — 52 hand-written, timestamp-prefixed SQLite `.sql` files (incremental `add_*`/`marker_*`, plus a squashed baseline with `AUTOINCREMENT`, `CREATE VIRTUAL TABLE … fts5`, `CREATE VIEW`, `CREATE TRIGGER`, `PRAGMA`). A Postgres backend needs a parallel migration set; these are not reusable as-is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 4   | **FTS5 full-text search** | **Large, highest-risk** | `releases_fts` virtual table + three sync triggers + the query builder in [`packages/core/src/fts.ts`](../../packages/core/src/fts.ts) + every `MATCH` site. No structural Postgres equivalent — must be reimplemented on `tsvector`/`tsquery` or `pg_trgm`. **Mitigant:** search is already _hybrid_ (FTS5 + Vectorize), so a Postgres port can lean harder on the vector leg and degrade lexical search rather than block on a full FTS rewrite. Ownership rules: [Lexical search](#lexical-search-ownership).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 5   | **Raw SQL**               | Large, diffuse          | ~430 `sql\`\`` fragments, heaviest in [`apps/mcp/src/tools.ts`](../../apps/mcp/src/tools.ts) and [`apps/api/src/queries/`](../../apps/api/src/queries/). Most idioms survive; SQLite-isms need case-by-case audit: `LOWER(...) LIKE`, integer-boolean predicates (`IS NULL OR = 0`), `db.all/get/run`result shapes, and D1's`.batch()`(needs a Postgres transaction analog; tests use`ensureBatchShim`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 6   | **D1 quirk assumptions**  | Small (parameterized)   | The 100-bound-parameter limit and the generic `IN`-clause chunk live as named capabilities in [`@buildinternet/releases-core/d1-limits`](../../packages/core/src/d1-limits.ts) (`D1_MAX_BINDINGS = 100`, `IN_ARRAY_CHUNK_SIZE = 90`), re-exported from [`apps/api/src/lib/d1-limits.ts`](../../apps/api/src/lib/d1-limits.ts) (which keeps the per-statement INSERT chunk sizes + bind-budget invariant tests). Shared with `packages/core-internal` (eligibility + overview-upsert) so a higher-limit backend can bump both layers in one place. (`search.ts` deliberately _caps_ its product-scoped `sourceIds` list rather than chunk-unions — a single product owning >90 sources is not a served shape.) The per-INSERT `.batch()` chunk sizes stay distinct constants by design — each divisor is row-shape-specific. `RELEASES_BATCH_CHUNK_SIZE` is `maxChunkLength` of the releases column count (one bind per column, so a fully-bound row cannot exceed the cap). Dynamic `OR` lists use `chunkForBindBudget`; same-day content-identity lookups chunk per day-range. |

## What is NOT in scope

These Cloudflare-specific stores are orthogonal to the _relational_ abstraction and
would remain as-is under a Postgres backend:

- **Vectorize** (semantic search) — coupled to the relational layer only at the hybrid-search seam (#4).
- **KV** (`EMBED_CACHE`, `LATEST_CACHE`, rate-limit / dedup namespaces), **R2** (`MEDIA`, `RAW_SNAPSHOTS`), **Durable Objects** (`StatusHub`, `ReleaseHub`, `SourceActor`, `OrgActor`). Note `StatusHub` uses DO-embedded storage; the actors re-read D1 through `createDb` and so are relational call sites, not independent stores.

## A phased path (only if/when there's a real driver)

The forcing function is concrete: a paying self-hoster, an OSS PR, or a D1 ceiling
(10 GB/db, the 100-param limit). Until then, stop at phase 0.

- **Phase 0 — keep the door open (ongoing, cheap, pays off regardless).**
  - Construction stays funneled through `createDb`.
  - **Repository layer:** new query code goes through `apps/api/src/queries/*`,
    not inline into route handlers, crons, or workflows. Prefer extending an
    existing query module over a sixth raw-SQL island (especially for search/FTS).
    Reads the MCP worker also needs go in `packages/queries` instead
    ([shared-queries.md](shared-queries.md)).
  - **Dialect hygiene on new code:** prefer ISO `text` timestamps; avoid new
    ad-hoc `json_extract` / integer-boolean predicates outside helpers; never
    hardcode bind-list sizes — use `@buildinternet/releases-core/d1-limits`.
  - **Entity IDs:** single typed nanoid; no dual-ID prep migrations
    ([Entity IDs](#entity-ids-invariant)).
  - **Lexical search:** no new `MATCH` call sites
    ([Lexical search](#lexical-search-ownership)).
  - Keep this doc current when a new seam appears.
- **Phase 1 — one factory, one layer (done).** The DB factory is hoisted into
  `@releases/lib/db`; `api`, `mcp`, `webhooks`, and `packages/search` all construct
  through it. This is the prerequisite that makes a backend branch a single edit.
- **Phase 2 — dialect-parameterize the schema.** Introduce a Postgres schema variant
  (`pgTable`/`pgView`, native `boolean`/`timestamptz`/`jsonb`/identity) behind a
  dialect switch. Generate a parallel Postgres migration set. Keep entity IDs as
  `text` typed nanoids unless dual-ID is explicitly chosen as a PG-only optimization.
- **Phase 3 — the hard seams.** Reimplement FTS on Postgres (`tsvector`/`pg_trgm`)
  behind one lexical module, audit the ~430 raw-SQL fragments for SQLite-isms,
  provide a transaction-based `.batch()` analog, and re-tune the bound-param
  chunking constants for the new ceiling.

## Per-source release rollup (`source_release_stats`)

Aggregate reads (the `/v1/stats` rollup, the org directory and its counts, per-org catalog stats) sum `source_release_stats`, one row per source, instead of counting every row of `releases_visible`. Those full counts were the top D1 read consumers and 1-3 s queries on a single-threaded database.

- The table holds `release_count`, `first_published_at` and `last_published_at` over exactly the rows `releases_visible` returns (not suppressed, not the coverage side of a link).
- SQLite triggers keep it current (migration `20261104230000_source_release_stats.sql`). An insert increments the row. A delete, a suppress or unsuppress, a `published_at` or `source_id` change, or a coverage link or unlink recomputes that one source's row. App code never writes to it.
- Source hide/delete and org hide are still read-time filters: readers join through `sources_visible` and `organizations_active`.
- "Last N days" counts are not stored, because they go stale. Readers range-scan `idx_releases_published` / `idx_releases_source_published` for them instead of putting a `CASE` inside a full scan.
- `reconcileSourceReleaseStats` rebuilds every row on the daily `45 4 * * *` tick and logs `source-release-stats`/`reconcile` with a `drifted` count. Drift should be zero; a non-zero count means a write path the triggers miss.
- Staleness scans keep their own newest-release clock: the newest unsuppressed `COALESCE(published_at, fetched_at)` on the base `releases` table, including coverage-side rows. `last_published_at` is `MAX(published_at)` over `releases_visible`, so the scans use a correlated subquery per source rather than that rollup or a join over every release.
- A new backend would need equivalent triggers, or app-level maintenance plus the reconcile.

## Read replication

D1 read replication is opt-in per query: only statements issued through a Sessions API handle (`env.DB.withSession(...)`) may be served by a replica; the plain binding always hits the primary. Replicas cost nothing extra (same `rows_read`/`rows_written` billing). Enabling it is a database setting (Dashboard → D1 → Settings, or `read_replication.mode: "auto"`), and disabling it is the kill switch — sessions then all run on the primary. There is no feature flag.

What uses a session today:

- **API worker** — `d1ReadSession()` (`apps/api/src/middleware/d1-session.ts`) swaps `c.env.DB` for a `first-unconstrained` session on a per-request copy of `env` for **anonymous reads only**: GET/HEAD with no `Authorization`, no cookie, no `X-Releases-Proxy-Key`, outside `/api/auth`, `/oauth2`, `/v1/me`, `/v1/admin`. Bookmarks are neither honored nor returned: D1 rejects a malformed or unknown inbound bookmark at query time (an anonymous-triggerable 500), read-your-writes clients are authenticated writers that stay on the primary anyway, and an edge-cached response would replay a stale outbound one. Existing `createDb(c.env.DB)` call sites need no change.
- **MCP worker** — anonymous callers' tool reads (`withReadReplicaDb` in `apps/mcp/src/index.ts`).

Deliberately on the primary: every write request; authenticated reads (token revocation and role changes must be seen at once); the web frontend, which sends the proxy key, so an ingest-triggered ISR revalidation never re-renders from a lagging replica and caches stale content until the next revalidate; Better Auth (`primaryD1Binding()` unwraps a session, and the auth instance cache keys on the underlying binding); crons, Workflows, `SourceActor`/`OrgActor`, queue consumers, and the webhooks worker (it loads a release right after it was created).

A write inside a session still goes to the primary and the session stays sequentially consistent, so a GET that writes (lookups materialization, usage logs) is safe. The `source_release_stats` triggers run on the primary in the writing transaction, so a replica sees release rows and counters together. Helpers: `openD1Session` / `primaryD1Binding` in `@releases/lib/db`.

## Follow-ups (deferred, not blocking)

1. ~~**Hoist `createDb` into a shared package**~~ — **done** ([#2002](https://github.com/buildinternet/releases/issues/2002)).
   `createDb` now lives in `@releases/lib/db`; all four consumers (`api`, `mcp`,
   `webhooks`, `packages/search`) build through it — removing the 3× duplication and the
   `log-search.ts` boundary violation. It landed in `packages/lib` (private,
   `db-errors`-adjacent) rather than a dedicated `@releases/db` package deliberately: a
   single ~30-line factory doesn't earn its own package, and `packages/lib` is already a
   dep of every consumer with no publish/CLI-install cost (it's `private`, and exports are
   per-entrypoint so importing `@releases/lib/logger` never pulls `drizzle-orm`).
   **Promote `@releases/lib/db` → a dedicated `@releases/db` package when phase 2/3 lands**
   (a `pgTable` schema variant behind a dialect switch, a parallel Postgres migration set,
   an FTS abstraction) — that's when a package named for its job stops being over-engineering
   and starts paying for itself. The move is mechanical: rename the export, update ~4 import
   sites.
2. ~~**Parameterize the D1 100-bound-param chunking**~~ (seam #6) — **done**
   ([#2009](https://github.com/buildinternet/releases/issues/2009),
   [#2011](https://github.com/buildinternet/releases/issues/2011)). The bare `90` in
   `queries/orgs.ts` and `queries/search.ts` routes through `IN_ARRAY_CHUNK_SIZE`; the
   capability constants themselves live in `@buildinternet/releases-core/d1-limits`
   (shared with `packages/core-internal`), re-exported from
   `apps/api/src/lib/d1-limits.ts` which keeps the per-statement INSERT chunk sizes +
   bind-budget invariant tests. A higher-limit backend can bump both layers in one place.
   `search.ts`'s `IN`-list cap was confirmed a deliberate product-scope ceiling
   (a product owning >90 sources isn't a served shape) and documented as such.
3. ~~**Document FTS ownership + entity-ID invariant**~~ — **done** (this doc:
   [Entity IDs](#entity-ids-invariant), [Lexical search](#lexical-search-ownership),
   [Backend capability map](#backend-capability-map)). Code comments in
   `packages/core/src/{id,fts}.ts` point here.
4. ~~**Converge MCP lexical search onto shared helpers**~~ — **done** (`@releases/search/releases-fts`
   / `searchReleasesFts`; MCP no longer owns a `MATCH`). Closed set:
   [Lexical search](#lexical-search-ownership).
5. **Phase 3 only:** introduce a real `LexicalSearch` interface when implementing a
   non-FTS5 backend (or when deliberately degrading lexical for self-host). Remaining
   consolidation: hybrid ID-only leg + org/source feed `MATCH ?` fragments. Not before.
