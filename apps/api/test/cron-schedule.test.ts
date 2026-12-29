/**
 * Daily D1-heavy jobs are staggered so they do not share Cloudflare's
 * 10-second overload window. Wrangler must register each tick, and the
 * scheduled handler must route it.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const scheduled = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

describe("daily cron stagger", () => {
  it("registers 04:00 / 04:15 / 04:45 UTC ticks in wrangler", () => {
    expect(wrangler).toContain('"0 4 * * *"');
    expect(wrangler).toContain('"15 4 * * *"');
    expect(wrangler).toContain('"45 4 * * *"');
  });

  it("keeps the staleness digest on 04:00 and moves the other two jobs off it", () => {
    const digest = scheduled.indexOf('if (event.cron === "0 4 * * *")');
    const demotion = scheduled.indexOf('if (event.cron === "15 4 * * *")');
    const reconcile = scheduled.indexOf('if (event.cron === "45 4 * * *")');
    expect(digest).toBeGreaterThan(-1);
    expect(demotion).toBeGreaterThan(digest);
    expect(reconcile).toBeGreaterThan(demotion);

    const digestBlock = scheduled.slice(digest, demotion);
    expect(digestBlock).toContain("staleness-digest-cron");
    expect(digestBlock).not.toContain("stub-demotion-cron");
    expect(digestBlock).not.toContain("source-release-stats-reconcile-cron");

    const demotionBlock = scheduled.slice(demotion, reconcile);
    expect(demotionBlock).toContain("stub-demotion-cron");

    const reconcileBlock = scheduled.slice(
      reconcile,
      scheduled.indexOf('if (event.cron === "30 4 * * *")'),
    );
    expect(reconcileBlock).toContain("source-release-stats-reconcile-cron");
  });
});
