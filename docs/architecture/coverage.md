# Release coverage and grouping

Multiple releases can cover the same underlying launch (marketing post + platform changelog + app version note). The `release_coverage` table (source in `packages/core-internal/src/schema-coverage.ts`, imported as `@releases/core-internal/schema-coverage`) records the canonical release and its coverage items with an audit trail (`decided_by = human:cli | agent:<model>`, `decided_at`).

## API surface

Coverage is managed through the API worker. Routes in `apps/api/src/routes/releases.ts`:

- `GET /v1/releases/:id/coverage` — fetch the canonical release and all rows that roll up into it.
- `POST /v1/releases/:id/coverage` — link coverage items to a canonical release (admin-auth).
- `DELETE /v1/releases/:id/coverage` — unlink `:id` from its cluster (admin-auth; idempotent, returns `{ unlinked: false }` when it wasn't in one).

Ingest-time grouping is deterministic code, not an agent: the changesets clusterer (`apps/api/src/lib/ingest/cluster-cascades.ts`, writing `decided_by = "system:changesets"`) links version-cascade coverage as releases land, and the retier only ever touches its own `system:changesets` rows — human/agent decisions are never clobbered. The version-line clusterer (`apps/api/src/lib/ingest/cluster-version-lines.ts`, `decided_by = "system:version-line"`) links three other shapes when a write lands: a release candidate and its stable on the same source and product line (same semver core, within 120 days; the line is the title with version and build tokens removed, and only when that stem names a platform such as iOS or Server — version-only titles and renamed titles with no platform word keep the semver-only grouping), a backport of the same normalized body on another version of that same line within 21 days, and sibling-package releases that share a version, body, and day across sources or package names. Inserts use `onConflictDoNothing`, so a changesets or human link already on a row is left alone, and only a cluster that includes a row from the current write is persisted. The `grouping-releases` skill (`.claude/skills/grouping-releases/`) is a **local Claude Code operator skill**, not part of the managed-agent bundle: it carries the judgment rubric for manual/batch curation (which co-published releases cover one launch, which item leads) and persists decisions through the coverage routes above with a `human:`/`agent:`-prefixed `decidedBy`. Bulk re-clustering over a historical window is not exposed as a first-class admin endpoint — run the skill over an explicit org + date window instead.

## Read-path behavior

Read paths (`latest`, `list`, search, MCP) hide coverage-side rows by default; pass `--include-coverage` (CLI) or `includeCoverage: true` (MCP) to surface them.

## Cron observability

Scheduled crons write one row per execution to the generic `cron_runs` table (`apps/api/src/db/schema-cron.ts`, keyed on `cron_name` so any cron can retrofit into it — current writers include the tombstone, OAuth-client, and search-query sweeps). `/status` → Cron tab shows the last 50 rows; filter `?status=aborted,dispatch_failed` for "things worth looking at." The status enum is `running | done | degraded | dispatch_failed | aborted`.

Escalation signal: two consecutive `dispatch_failed` rows for the same `cron_name` means escalate — the likely cause is a bad deploy of a downstream worker.

Admin API: `GET /v1/admin/cron-runs{,/:id}`.

> The daily scrape-no-feed **agent sweep** that originally owned this table was retired when the scrape/agent drain moved onto the `OrgActor` DO (#1822/#1946); the `cron_runs` observability + email plumbing it introduced remains as shared infrastructure. See [remote-mode.md → OrgActor drain](remote-mode.md).

### Email notifications

A cron can send a summary email via Cloudflare Email Routing (`send_email` binding) by calling `sendCronReport(env, report)` after finalizing its run row — one report per run, regardless of status. The subject prefixes `[degraded]` / `[failed]` / `[aborted]` so inbox filters can surface failures without parsing the body. Implementation is generic (`apps/api/src/lib/email/{email,cron-report,notifications}.ts`).

Configuration (all in `apps/api/wrangler.jsonc` under `vars`):

- `EMAIL_NOTIFY_ENABLED` — `"false"` disables sending without removing the binding.
- `EMAIL_NOTIFY_TO` — recipient; must be verified in Cloudflare Email Routing.
- `EMAIL_FROM` — sender; domain must have Email Routing enabled.
- `ADMIN_BASE_URL` — base URL used in the body to link `/v1/admin/cron-runs/:id`.

If the `SEND_EMAIL` binding is absent (e.g. local dev, tests) the helper logs `[notifications] skipped … no_binding` and returns — the cron itself never fails on a notification error.

Ad-hoc test send (admin-auth, deployed env): `POST /v1/workflows/notifications-test` fabricates a sample `CronReport` and sends it without waiting for the cron to fire. Body fields: `{ to?, status?, cronName?, plain?, subject?, body? }`. CLI wrapper: `releases admin notify test [--status …] [--to …] [--plain]`.
