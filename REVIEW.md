# Review instructions

These notes are for whoever reviews a PR here, person or agent. Review runs when someone asks for it (for example by mentioning `@claude`); it isn't required on every PR.

The worst failures in this repo are a user seeing or changing data they shouldn't, a write path that skips auth or scope checks, and a bad D1 migration. Merging to main deploys the workers and applies D1 migrations right away, so treat any of those as Important.

- Back every claim about behavior with a file and line.
- If a bug is part of a pattern, say so, so every case gets fixed.
- Auth and scopes: new routes start internal, write and admin routes check scope, user `relu_` keys stay read-only, and nothing new sits under a namespace whose `.use()` gate it doesn't expect (see `apps/api/test/route-gate-isolation.test.ts`).
- D1: new statements stay under 100 bound parameters, schema changes come with a migration in `apps/api/migrations/`, and a migration is safe to apply while the old worker is still serving.
- Gates that read robots.txt, Content-Signal, ownership or webhook URL safety must fail closed on an ambiguous response.
- This repo is public: flag any home-directory path, personal email, real token or customer data in the diff.
- Worker code must not import the file-backed logger or better-auth (in `apps/mcp`).
- Skip lockfiles, generated files (the OpenAPI snapshot and generated docs pages), and anything CI already checks: lint, format, types and tests.
- Style and naming are Nits. Report five at most.
- On a re-review, look at what changed since the last review instead of starting over.
