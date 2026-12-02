import type { ReleaseLatestItem } from "@buildinternet/releases-api-types";
import { resolveSourceKind } from "@buildinternet/releases-core/kinds";
import { logEvent } from "@releases/lib/log-event";
import { renderEmail, subjectNames, type EmailBlock } from "@releases/rendering/email-shell";
import type { AuthEmailBinding } from "../../auth/email.js";

export interface DigestEmailEnv {
  AUTH_EMAIL?: AuthEmailBinding;
  DIGEST_EMAIL_FROM?: string;
  ENVIRONMENT?: string;
}

export interface DigestEmailContent {
  recipientName: string | null;
  cadence: "daily" | "weekly";
  releases: ReleaseLatestItem[];
  /** Web origin, e.g. https://releases.sh — release/org links are built from it. */
  baseUrl: string;
  /** Manage-preferences URL (the /following page). */
  manageUrl: string;
  /** One-click unsubscribe URL (the reld_ token lane). */
  unsubscribeUrl: string;
  /**
   * The run-start instant the digest covers up to (ISO-8601) — drives the dated
   * qualifier in the subject/title. Daily labels with this date; weekly labels
   * "week of" the start of the 7-day window ending here. Omitted ⇒ no date shown
   * (backward compatible).
   */
  referenceDate?: string;
}

export type DigestEmailInput = DigestEmailContent & { to: string };

const DEFAULT_FROM = "digests@send.releases.sh";
const FROM_NAME = "Releases Index";

function bestTitle(r: ReleaseLatestItem): string {
  return r.titleShort || r.titleGenerated || r.title || r.version || "Update";
}

/** Lowercased, whitespace-collapsed, trailing-punctuation-stripped — for equality
 *  checks between a title and its summary and for boilerplate matching. */
function norm(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!]+$/, "")
    .toLowerCase();
}

// Titles that carry no signal on their own — rendered muted rather than as a
// prominent accent link, so a "bug fixes" note doesn't read as loudly as a real
// feature post.
const LOW_SIGNAL_TITLE =
  /^(bug fixes|minor (bug )?fixes|various (bug )?fixes|bug fixes and (small )?(improvements|performance improvements)|(small|general|stability|performance) improvements)$/;

function isLowSignalPost(r: ReleaseLatestItem): boolean {
  return LOW_SIGNAL_TITLE.test(norm(bestTitle(r)));
}

/** A post's summary, or null when it's absent or merely restates the title (e.g.
 *  a "Bug fixes and small improvements" body under the same headline) — dropping
 *  the duplicate keeps the post to one line instead of echoing itself. */
function postSummary(r: ReleaseLatestItem): string | null {
  const s = (r.summary ?? "").trim();
  if (!s) return null;
  if (norm(s) === norm(bestTitle(r))) return null;
  return s;
}

// Subject/title dates render in Eastern time to match the project's ET day
// convention (etDayKey) — a digest "for Jun 24" reads as the US-Eastern day,
// not a UTC boundary that flips hours earlier.
// Built on first use: a time-zone-aware Intl formatter loads ICU zone data,
// which would otherwise run during worker startup.
let digestDateFmt: Intl.DateTimeFormat | undefined;
function digestDateFormatter(): Intl.DateTimeFormat {
  digestDateFmt ??= new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return digestDateFmt;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * The dated qualifier for the subject/title: the START of the covered window, for
 * both cadences — `Jun 23, 2026` for a daily digest that ran on the 24th, and
 * `week of Jun 17, 2026` for a weekly one. Labelling the run instant instead dated
 * a digest with a day it barely covers: the cron fires at 09:00 ET, so a "Jun 24"
 * daily was overwhelmingly Jun 23's news. The window is anchored to the run date
 * minus one cadence, so the label tracks the cadence regardless of the recipient's
 * last-digest watermark.
 */
function digestDateLabel(cadence: "daily" | "weekly", referenceDate: string): string {
  const end = new Date(referenceDate);
  if (cadence === "weekly") {
    return `week of ${digestDateFormatter().format(new Date(end.getTime() - WEEK_MS))}`;
  }
  return digestDateFormatter().format(new Date(end.getTime() - DAY_MS));
}

/**
 * Where a release row in the digest sends the reader. Mirrors the web feed policy
 * in `apps/web/src/lib/release-link.ts` (`releaseLinkTarget`): `/release/<id>` pages are
 * noindexed stubs of upstream content, so the default click goes straight to the
 * upstream page whenever the release has a referenceable http(s) URL. The on-site
 * permalink stays the fallback — the slugged canonical (`webUrl`, populated when the
 * row is mapped with a webBase), then the bare-ID path, which 308s to canonical.
 */
function releaseUrl(baseUrl: string, r: ReleaseLatestItem): string {
  const upstream = (r.url ?? "").trim();
  if (/^https?:\/\//i.test(upstream)) return upstream;
  return r.webUrl ?? `${baseUrl}/release/${r.id}`;
}

// A release folds into a compact per-product rollup — instead of a hero post —
// when it's a GitHub version-tag drop OR its resolved kind is "sdk". Both are the
// high-frequency, low-signal rows a reader wants compressed to a line, not the
// content posts that earn a title + summary. Using the `kind` signal (surfaced on
// /releases/latest, #2051) means an SDK published via a feed collapses too, not
// just GitHub tags — the "always prioritize non-SDK over SDK" intent.
function isRollupItem(r: ReleaseLatestItem): boolean {
  return r.source.type === "github" || resolveSourceKind(r.source, r.product ?? null) === "sdk";
}

/**
 * A release the AI scored high-signal (importance >= 4, the same threshold the web
 * surfaces as a flame). A within-structure ordering nudge keys off this: high-signal
 * posts lead their org section and orgs carrying one float up. NULL/undefined
 * importance is `unknown`, never `unimportant` — it stays in the chronological bulk,
 * never promoted, but also never demoted below a scored-low post. Deliberately a
 * binary lead (not a full importance sort): a digest is a time window, so we only
 * lift the genuinely notable and leave the rest in published order.
 */
const HIGH_SIGNAL_IMPORTANCE = 4;
function isHighSignal(r: ReleaseLatestItem): boolean {
  return (r.importance ?? 0) >= HIGH_SIGNAL_IMPORTANCE;
}

function partitionOrgItems(items: ReleaseLatestItem[]): {
  posts: ReleaseLatestItem[];
  rollups: ReleaseLatestItem[];
} {
  const posts: ReleaseLatestItem[] = [];
  const rollups: ReleaseLatestItem[] = [];
  for (const r of items) (isRollupItem(r) ? rollups : posts).push(r);
  // Lead an org's posts with its high-signal ones, preserving published-desc order
  // within each tier (Array#sort is stable). Rollups (GitHub tags / SDK churn) are
  // importance-agnostic by design and keep their per-product grouping untouched.
  posts.sort((a, b) => Number(isHighSignal(b)) - Number(isHighSignal(a)));
  return { posts, rollups };
}

/**
 * Collapse a day's rollup releases into per-product buckets, keyed on the
 * server-resolved group identity (`groupSlug`/`groupName` = product ?? source,
 * #1234) so it matches the web timeline. Preserves input (published-desc) order.
 */
function groupByProduct(
  rollups: ReleaseLatestItem[],
): Array<{ label: string; items: ReleaseLatestItem[] }> {
  const groups = new Map<string, { label: string; items: ReleaseLatestItem[] }>();
  for (const r of rollups) {
    const key = r.groupSlug ?? r.product?.slug ?? r.source.slug;
    let g = groups.get(key);
    if (!g) {
      g = { label: r.groupName ?? r.product?.name ?? r.source.name, items: [] };
      groups.set(key, g);
    }
    g.items.push(r);
  }
  return [...groups.values()];
}

function versionLabel(r: ReleaseLatestItem): string {
  return r.version || r.title || "—";
}

/** Trim a blurb to a single, length-capped line. */
function clampLine(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  const LIMIT = 130;
  return one.length > LIMIT ? `${one.slice(0, LIMIT - 1).trimEnd()}…` : one;
}

/**
 * A one-line blurb for a rollup release, or null when it carries no real notes.
 * The generated `titleShort` is the canonical one-liner and — crucially — is
 * precisely null for the low-information drops (dependency bumps, auto-generated
 * "Full Changelog" releases), so its presence doubles as the substance signal.
 * Falls back to the body summary only when that isn't itself changelog boilerplate.
 */
function tagBlurb(r: ReleaseLatestItem): string | null {
  const short = (r.titleShort ?? "").trim();
  if (short) return clampLine(short);
  const summary = (r.summary ?? "").trim();
  if (!summary) return null;
  const bare = summary.replace(/[*`#]/g, "").trim();
  if (/^full changelog\b/i.test(bare)) return null;
  if (/^(patch|minor|major) changes\b/i.test(bare)) return null;
  return clampLine(summary.replace(/^#{1,6}\s*/, "").replace(/^[-*]\s*/, ""));
}

/**
 * Compress a per-product rollup to a single representative release: its version is
 * the only pill shown, its notes become the "Latest —" line, and every other
 * release folds into "and N more". The representative is the most recent release
 * that carries real notes (so the pill and the blurb describe the same release),
 * falling back to the newest when the whole burst is note-less. Enumerating every
 * version was the noise the redesign set out to kill — five tags on one SDK now
 * read as one version + "and 4 more", not five near-identical rows.
 */
function rollupView(items: ReleaseLatestItem[]): {
  rep: ReleaseLatestItem;
  blurb: string | null;
  hiddenCount: number;
} {
  for (const r of items) {
    const b = tagBlurb(r);
    if (b) return { rep: r, blurb: b, hiddenCount: items.length - 1 };
  }
  return { rep: items[0], blurb: null, hiddenCount: items.length - 1 };
}

/** The product (or source) page on the web app — where "and N more" sends the reader. */
function productPageUrl(baseUrl: string, r: ReleaseLatestItem): string {
  const org = r.source.orgSlug;
  const slug = r.groupSlug ?? r.product?.slug ?? r.source.slug;
  return org ? `${baseUrl}/${org}/${slug}` : releaseUrl(baseUrl, r);
}

/** The org avatar to render beside its heading: the explicit stored avatar, else
 *  the GitHub handle's `.png`, else none (heading renders text-only). */
function orgAvatarSrc(source: ReleaseLatestItem["source"]): string | null {
  if (source.orgAvatarUrl) return source.orgAvatarUrl;
  if (source.orgGithubHandle) return `https://github.com/${source.orgGithubHandle}.png?size=48`;
  return null;
}

/** Group releases by owning org slug, preserving input (published-desc) order. */
function groupByOrg(releases: ReleaseLatestItem[]): Array<{
  orgSlug: string | null;
  orgName: string;
  avatar: string | null;
  items: ReleaseLatestItem[];
}> {
  const groups = new Map<
    string,
    { orgSlug: string | null; orgName: string; avatar: string | null; items: ReleaseLatestItem[] }
  >();
  for (const r of releases) {
    const key = r.source.orgSlug ?? r.source.name;
    let g = groups.get(key);
    if (!g) {
      // Heading is the org's display name ("Cloudflare"), not a source name
      // ("Cloudflare workerd"). Fall back to the source name only when the
      // source has no owning org (orgName/orgSlug null).
      g = {
        orgSlug: r.source.orgSlug,
        orgName: r.source.orgName ?? r.source.name,
        avatar: orgAvatarSrc(r.source),
        items: [],
      };
      groups.set(key, g);
    }
    g.items.push(r);
  }
  // Float orgs that carry a high-signal release above the rest, preserving the
  // published-desc order among orgs within each tier (stable sort). Chronology is
  // still the default spine — only a genuinely notable release reorders the sections.
  const ordered = [...groups.values()];
  ordered.sort((a, b) => Number(b.items.some(isHighSignal)) - Number(a.items.some(isHighSignal)));
  return ordered;
}

/** Short form for the subject line — the year is noise in an inbox list. */
let digestSubjectFmt: Intl.DateTimeFormat | undefined;
function digestSubjectFormatter(): Intl.DateTimeFormat {
  digestSubjectFmt ??= new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
  });
  return digestSubjectFmt;
}

function subjectDateLabel(cadence: "daily" | "weekly", referenceDate: string): string {
  const end = new Date(referenceDate);
  const start = new Date(end.getTime() - (cadence === "weekly" ? WEEK_MS : DAY_MS));
  return cadence === "weekly"
    ? `week of ${digestSubjectFormatter().format(start)}`
    : digestSubjectFormatter().format(start);
}

export function buildDigestEmail(content: DigestEmailContent): {
  subject: string;
  text: string;
  html: string;
} {
  const { releases, baseUrl, manageUrl, unsubscribeUrl, cadence, referenceDate } = content;
  const n = releases.length;
  const updates = `${n} update${n === 1 ? "" : "s"}`;
  const groups = groupByOrg(releases);
  const orgNames = groups.map((g) => g.orgName);

  // The cadence is a preference the reader set, not news. What distinguishes one
  // digest from the next is who shipped, how much, and which window it covers —
  // in that order.
  const who = subjectNames(orgNames);
  const dateLabel = referenceDate ? digestDateLabel(cadence, referenceDate) : "";
  const shortDate = referenceDate ? subjectDateLabel(cadence, referenceDate) : "";
  const subject = [`Releases Index digest`, who, updates, shortDate]
    .filter(Boolean)
    .join(" · ")
    .replace("Releases Index digest · ", "Releases Index digest — ");

  const orgSpan = groups.length > 1 ? ` across ${groups.length} orgs` : "";

  const blocks: EmailBlock[] = groups.map((g) => {
    const { posts, rollups } = partitionOrgItems(g.items);
    return {
      t: "orgGroup",
      name: g.orgName,
      url: g.orgSlug ? `${baseUrl}/${g.orgSlug}` : undefined,
      avatarUrl: g.avatar,
      posts: posts.map((r) => ({
        title: bestTitle(r),
        url: releaseUrl(baseUrl, r),
        summary: postSummary(r),
        meta: r.product ? r.product.name : null,
        highSignal: isHighSignal(r),
        // "Bug fixes and small improvements" shouldn't read as loudly as a real
        // feature post, so it stays ink rather than becoming an accent link.
        muted: isLowSignalPost(r),
      })),
      // Per-product rollup: one row — product, the representative version, and
      // "and N more". Deliberately not an enumerated version list.
      rollups: groupByProduct(rollups).map((tg) => {
        const { rep, blurb, hiddenCount } = rollupView(tg.items);
        return {
          product: tg.label,
          count: tg.items.length,
          version: versionLabel(rep),
          blurb: blurb ? `Latest — ${blurb}` : null,
          more: hiddenCount > 0 ? `and ${hiddenCount} more` : null,
          url: hiddenCount > 0 ? productPageUrl(baseUrl, rep) : releaseUrl(baseUrl, rep),
          versionUrl: releaseUrl(baseUrl, rep),
        };
      }),
    };
  });

  const { html, text } = renderEmail({
    lane: `Digest · ${cadence === "weekly" ? "Weekly" : "Daily"}`,
    title: `${updates}${orgSpan}`,
    subtitle: [dateLabel, cadence].filter(Boolean).join(" · "),
    preheader: orgNames.length > 0 ? subjectNames(orgNames, 4) : undefined,
    blocks,
    footer: {
      reason: `You received this ${cadence} digest because you follow releases on Releases Index and opted in to email updates.`,
      links: [
        { label: "Manage digest preferences", href: manageUrl },
        { label: "Unsubscribe", href: unsubscribeUrl },
      ],
    },
    // The inbox button opens the feed the digest was built from.
    action: { kind: "view", name: "View feed", url: manageUrl },
  });

  return { subject, text, html };
}

/**
 * Send one rendered reader-digest message through the Cloudflare Email Sending
 * binding with RFC 8058 one-click unsubscribe headers. Never throws: a missing
 * binding or send error comes back as `{ sent: false }` (logged under `log`).
 * Shared by the follows digest and the collection weekly digest (#2459).
 */
export async function sendDigestMail(
  env: DigestEmailEnv,
  msg: { to: string; subject: string; text: string; html: string; unsubscribeUrl: string },
  log: { component: string } & Record<string, unknown>,
): Promise<{ sent: boolean; reason?: "no_binding" | "error" }> {
  const from = `${FROM_NAME} <${env.DIGEST_EMAIL_FROM || DEFAULT_FROM}>`;

  if (!env.AUTH_EMAIL) {
    logEvent("warn", {
      ...log,
      event: "email-no-binding",
      message: `AUTH_EMAIL binding absent; digest not sent to ${msg.to}`,
      environment: env.ENVIRONMENT,
    });
    return { sent: false, reason: "no_binding" };
  }

  try {
    await env.AUTH_EMAIL.send({
      to: msg.to,
      from,
      subject: msg.subject,
      text: msg.text,
      html: msg.html,
      headers: {
        "List-Unsubscribe": `<${msg.unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
    logEvent("info", {
      ...log,
      event: "email-sent",
      message: `Sent digest to ${msg.to}`,
      environment: env.ENVIRONMENT,
    });
    return { sent: true };
  } catch (err) {
    logEvent("error", {
      ...log,
      event: "email-send-failed",
      message: `Failed to send digest to ${msg.to}`,
      error: err instanceof Error ? err.message : String(err),
      environment: env.ENVIRONMENT,
    });
    return { sent: false, reason: "error" };
  }
}

/** Render + send a follows digest. Never throws (see `sendDigestMail`). */
export async function sendDigestEmail(
  env: DigestEmailEnv,
  input: DigestEmailInput,
): Promise<{ sent: boolean; reason?: "no_binding" | "error" }> {
  const { subject, text, html } = buildDigestEmail(input);
  return sendDigestMail(
    env,
    { to: input.to, subject, text, html, unsubscribeUrl: input.unsubscribeUrl },
    { component: "digest", cadence: input.cadence, count: input.releases.length },
  );
}
