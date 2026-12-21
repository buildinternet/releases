# Releases

Changelog indexer and registry for AI agents and developers. This monorepo holds the API worker (Hono + Cloudflare D1 via Drizzle), the remote MCP server, the webhooks queue worker, the Next.js web app, and the `releases` CLI (`apps/cli/`, published as `@buildinternet/releases`). Runtime is Bun, TypeScript in strict mode.

Maps: [apps/README.md](apps/README.md), [packages/README.md](packages/README.md), and the task-based reader's guide in [docs/README.md](docs/README.md). Feature deep dives live in `docs/architecture/` (index below).

This file only holds what the code doesn't show you: commands, rules, and the reasons behind them. Keep each new entry to one sentence plus a pointer to the doc that owns the detail.

## Commands

- `bun run check` runs lint with type-checking (oxlint + oxlint-tsgolint) and the oxfmt format check. Run it before opening a PR.
- `bun run test` runs the full suite as several `bun test` processes. It's not part of `check`.
- `apps/mcp` is outside the root workspace (it pins zod to the MCP SDK's copy), so it needs its own `bun install`, and CI type-checks it with `npx tsc --noEmit`.
- Evals in `tests/evals/` call paid AI APIs and take minutes, so only run them when asked. `bun run eval:evaluation` is the in-repo one; parsing and discovery evals live in `apps/cli/`.
- Local dev, worktree bootstrap and local D1 parity: [local-development.md](docs/architecture/local-development.md). Wrap manual local wrangler D1 commands in `node scripts/run-timed.mjs <sec> -- …`, because a timed-out command can otherwise leave a multi-GB miniflare process running.

## Tests

- `apps/api` and `apps/cli` run in their own `bun test` processes because `mock.module()` is process-global and can't be undone. `tests/adapters/` mocks a module that `apps/api` imports for real. Keep `tests/adapters/`, `apps/mcp` and `apps/webhooks` in the root multi-directory run. Details: [workspace-layout.md](docs/architecture/workspace-layout.md).
- To fake a third-party module, pass a fake through an existing seam (for example `MockLanguageModelV3` from `ai/test`) rather than `mock.module`. Mocking `ai` once broke unrelated suites depending on test order.
- New CLI flags and subcommands are registered in the single table in `apps/cli/tests/unit/command-surface.test.ts`, not in new subprocess `--help` tests.

## Rules

- This repo is public, so keep personal data out of every committed file, including `docs/plans/` and `docs/superpowers/`. Write home paths as `~/…`, use `@example.com` emails, and never commit real tokens or customer data.
- Don't edit `.env` files; the user edits them. Required vars are listed in `.env.example`, and app vars use the `RELEASES_` prefix.
- Worker code (`apps/api`, `apps/mcp`, `apps/webhooks`) logs with `logEvent()` from `@releases/lib/log-event`. The `@buildinternet/releases-lib/logger` is file-backed and only works in the CLI and runtime-neutral packages. See [logging.md](docs/architecture/logging.md).
- API errors are thrown as a `ReleasesError` subclass and serialized by `respondError`, so every error has the same envelope. Don't build error JSON by hand. See [errors.md](docs/architecture/errors.md).
- D1 allows at most 100 bound parameters per statement. Chunk dynamic `IN`/`OR` lists and batch inserts with `maxChunkLength` / `chunkForBindBudget` from `@buildinternet/releases-core/d1-limits`, or poll and ingest fail with "too many SQL variables". See [storage-portability.md](docs/architecture/storage-portability.md).
- The DB schema lives in `packages/core/src/schema.ts`. A schema change needs a new migration in `apps/api/migrations/` (CI checks this), and migrations run automatically when main deploys.
- Entity IDs are a single typed nanoid (`rel_`, `src_`, `org_`, …) used as both primary key and public ID. New SQL goes in `apps/api/src/queries/*`, reads shared by the API and MCP workers go in `packages/queries`, and there should be no new `releases_fts MATCH` call sites.
- Anonymous API and MCP reads run on D1 read replicas. Anything that must read its own write across requests has to stay on the primary binding. See [storage-portability.md → Read replication](docs/architecture/storage-portability.md#read-replication).
- `packages/core`, `packages/api-types` and `packages/sdk` are published to npm. Wire changes are additive, and a rename or removal keeps a deprecated alias for one minor version. Keep relative imports in `packages/core` extensionless, because Turbopack can't map `./x.js` to `./x.ts` there.
- Don't add a feature flag by default, since every flag is a permanent registry entry, runtime branch and pair of Flagship keys. Add one only for a real kill switch, a staged rollout you plan to ramp, or a lever you'd pull without redeploying. See [feature-flags.md](docs/architecture/feature-flags.md).
- Opt-out and safety gates fail closed: an ambiguous or unparseable response returns refuse or unknown, never proceed, and the strictest directive wins. The reference gate is `.claude/skills/local-ingest/preflight.ts`.
- `source.url` is the page a human would visit. Machine fetch endpoints, like a feed URL or a GitHub changelog override, go in source metadata.
- New API routes start internal. Making one public means listing it in `apps/api/src/api-surface.ts` with a tag, request body and 2xx schema (enforced by `scripts/check-openapi-coverage.ts`), then regenerating the docs with `bun run docs:openapi`.
- Inbound provider webhooks live at `/v1/inbound/<provider>` and check their own secret. A router's `.use("/prefix/*")` also gates other routers' routes, so never mount a receiver under a gated namespace. See [routing.md](docs/architecture/routing.md).
- Products and sources share the `/{org}/{slug}` URL namespace, so any new product or source write path has to check `isSlugHeldByProduct` / `isSlugHeldBySource`.
- Never import better-auth into `apps/mcp`, because of its zod pin. The MCP worker verifies OAuth JWTs through `@releases/lib/oauth-jwt`.
- Passkey `rpID` and `origin` come from `derivePasskeyRp(env)` (the web origin), not Better Auth's default, because the ceremony runs on `releases.sh` and not the API host. The device-auth `verificationUri` must also be an absolute web URL.
- User `relu_` API keys are capped at read scope. OAuth scope ceilings come from `user.role`, where NULL means read-only, and roles change through `releases admin user set-role`, not env vars. See [remote-mode.md → Auth model](docs/architecture/remote-mode.md).
- Calls from the API worker to the web app reuse the one service key (`RELEASES_SERVICE_KEY` / `WEB_SERVICE_KEY`). Don't mint a per-feature secret.
- A fetch `revalidate` anywhere in the web root layout's import graph caps ISR for every route. `apps/web/src/lib/isr.test.ts` guards this.
- Docs pages are MDX in `apps/web/src/content/docs/`. Add `<slug>.mdx` and list it in `meta.json`, and give every component a markdown fallback so the `.md`/llms export keeps it.
- Model IDs are pinned in `@releases/lib/models`. A bump changes the pin and its `ANTHROPIC_PRICING` row.
- Use `daysAgoIso()` from `@buildinternet/releases-core/dates` for date cutoffs.
- Firecrawl webhook diffs have no `@@` hunk headers, so parse them only with `addedContentFromDiff`.
- `bun run db:backup` dumps hold real user data. Never commit or upload them.

## Staging

Staging is a read surface plus an agent sandbox, not a full replica: no crons, no webhooks, no Vectorize, and access is key-gated. See [staging.md](docs/architecture/staging.md).

## Legacy naming

The project used to be called "Released". Cloudflare resources keep the `released-` prefix (`released-db`, `released-media`, `released-raw`) because renaming them is a live migration. Everything else, including env vars, headers, package names and copy, uses "Releases".

## Architecture docs

- [local-development.md](docs/architecture/local-development.md): portless dev URLs, worktrees, local D1, auth rate limits
- [workspace-layout.md](docs/architecture/workspace-layout.md): workspaces, carved-out `apps/mcp`, test process isolation, package map
- [staging.md](docs/architecture/staging.md) and [deploy-coupling.md](docs/architecture/deploy-coupling.md): staging, account-scoped bindings for forks
- [remote-mode.md](docs/architecture/remote-mode.md): auth model, tokens, OAuth, rate limits, crons, workflow-based ingest, actors
- [ingest.md](docs/architecture/ingest.md), [extract.md](docs/architecture/extract.md), [firecrawl-monitoring.md](docs/architecture/firecrawl-monitoring.md), [local-ingest.md](docs/architecture/local-ingest.md): fetching, parsing, extraction, backfills
- [storage-portability.md](docs/architecture/storage-portability.md), [shared-queries.md](docs/architecture/shared-queries.md): D1 seams, IDs, bind limits, read replication
- [routing.md](docs/architecture/routing.md), [errors.md](docs/architecture/errors.md), [idempotency.md](docs/architecture/idempotency.md): REST surface, error envelope, replay-safe POSTs
- [web.md](docs/architecture/web.md): changelog API, OG images, overviews, collections, media, docs pages, ISR
- [mcp.md](docs/architecture/mcp.md), [mcp-cimd-interop.md](docs/architecture/mcp-cimd-interop.md): MCP server and generic MCP client OAuth
- [well-known-config.md](docs/architecture/well-known-config.md): `releases.json` manifest, self-serve listing, ownership claims
- [taxonomy.md](docs/architecture/taxonomy.md), [coverage.md](docs/architecture/coverage.md): classification axes, release coverage
- [semantic-search.md](docs/architecture/semantic-search.md), [semantic-alerts.md](docs/architecture/semantic-alerts.md): Vectorize search, semantic alerts
- [content-pipelines.md](docs/architecture/content-pipelines.md), [ai-gateway.md](docs/architecture/ai-gateway.md), [classification-analytics.md](docs/architecture/classification-analytics.md): scheduled AI content, model lanes, classifier analytics
- [emails.md](docs/architecture/emails.md), [events.md](docs/architecture/events.md), [logging.md](docs/architecture/logging.md), [feature-flags.md](docs/architecture/feature-flags.md)
- [workspaces.md](docs/architecture/workspaces.md), [uploads-oauth.md](docs/architecture/uploads-oauth.md): user workspaces, uploads.sh client
- [cli-distribution.md](docs/architecture/cli-distribution.md), [agents.md](docs/architecture/agents.md), [maintenance-workspace.md](docs/architecture/maintenance-workspace.md): CLI publishing, agent onboarding, maintenance runs
