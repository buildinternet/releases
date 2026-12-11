/**
 * Group release candidates, backports, and sibling-package releases that
 * describe one launch. Content-hash dedup leaves these rows in place (they
 * are different versions or packages); this clusterer links the extras as
 * coverage so the feed shows one item.
 *
 * Conservative on purpose. A pair links only on a structural signal:
 * prerelease → stable on one source and product line, the same normalized
 * body on two version lines of one product line within a few weeks, or the
 * same body and version across sibling packages on the same day. Unrelated
 * same-day posts stay separate.
 *
 * A product line is the title with version and build tokens removed, and
 * only when that stem names a platform (iOS, Server, Desktop, …). Titles
 * that don't — a bare version, a renamed App Store name — stay on today's
 * source + semver grouping, so a single-line source still rolls up.
 */
import { isPrereleaseVersion } from "@buildinternet/releases-core/prerelease";
import { computeVersionSort } from "@buildinternet/releases-core/version-sort";
import {
  publishedDay,
  versionIdentity,
  type VersionIdentity,
} from "@buildinternet/releases-core/content-dedup";

const DAY_MS = 24 * 60 * 60 * 1000;
/** An rc and its stable ship weeks apart; beyond a season they are different launches. */
const RC_WINDOW_MS = 120 * DAY_MS;
/** A backport of the same notes lands with the main release, not months later. */
const BACKPORT_WINDOW_MS = 21 * DAY_MS;

/**
 * Words that are not a product name. Dropped so "Rex for iOS" and
 * "Rex for iOS Release" share a stem, without touching platform tokens.
 */
const STEM_FILLER = new Set([
  "a",
  "an",
  "the",
  "for",
  "and",
  "of",
  "release",
  "releases",
  "released",
  "shipped",
  "version",
  "versions",
  "update",
  "updates",
  "changelog",
  "build",
  "alpha",
  "beta",
  "rc",
  "preview",
  "nightly",
  "canary",
  "prerelease",
  "stable",
  "final",
  "ga",
  "latest",
]);

/**
 * Platform tokens that mark a separate product line inside one changelog.
 * "Rex for iOS" and "Rex Server" both ship 1.0.0; the token is what keeps
 * the stable of one from hiding the other. Marketing renames ("Sell. Run a
 * business." vs "Ecommerce business") have none of these, so they stay one line.
 */
const PLATFORM_QUALIFIERS = new Set([
  "ios",
  "ipados",
  "ipad",
  "macos",
  "mac",
  "osx",
  "android",
  "windows",
  "linux",
  "server",
  "desktop",
  "web",
  "cli",
  "mobile",
  "watchos",
  "tvos",
  "visionos",
  "chromeos",
]);

export interface VersionLineInput {
  id: string;
  sourceId: string;
  version: string | null;
  title: string;
  content: string;
  publishedAt: string | null;
  /** sha256 of the normalized body, or null when the body is too short to compare. */
  bodyHash: string | null;
}

export interface VersionLineCluster {
  canonicalId: string;
  coverageIds: string[];
  reason: string;
}

interface Annotated extends VersionLineInput {
  identity: VersionIdentity | null;
  /** Semver core (`1.2.0`) when the row has a version token. */
  base: string | null;
  /** Title with version/build tokens removed, or null when nothing remains. */
  stem: string | null;
  /** `stem` when it names a platform; null when the title does not. */
  lineKey: string | null;
  prerelease: boolean;
  sort: string | null;
  time: number | null;
  day: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Product-line stem: the title minus version and build tokens.
 * "Rex for iOS 1.0.1-preview.2301" → "rex ios". "1.2.0" → null.
 * "Navigation SDK v3.35.0" → "navigation sdk".
 */
export function productLineStem(title: string, version?: string | null): string | null {
  if (typeof title !== "string" || !title.trim()) return null;
  let text = title;
  if (typeof version === "string" && version.trim()) {
    const raw = version.trim();
    const bare = raw.replace(/^v/i, "");
    for (const token of new Set([raw, bare, bare ? `v${bare}` : ""])) {
      if (!token) continue;
      text = text.replace(new RegExp(escapeRegExp(token), "gi"), " ");
    }
  }
  // Fresh regexes per call — a shared /g pattern keeps lastIndex.
  text = text
    .replace(/\bv?\d+\.\d+\.\d+(?:[-+][\w.]+)?\b/gi, " ")
    .replace(/\(\s*(?:build\s*)?[a-f0-9][a-f0-9.]{2,}\s*\)/gi, " ")
    .replace(/\bbuild\s*\d+\b/gi, " ")
    .replace(/\b[a-f0-9]{7,}\b/gi, " ")
    .replace(/\b\d{4,}\b/g, " ");
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word && !STEM_FILLER.has(word) && !/^\d+$/.test(word));
  if (words.length === 0) return null;
  return words.join(" ");
}

function productLineKey(stem: string | null): string | null {
  if (!stem) return null;
  const namesPlatform = stem.split(" ").some((word) => PLATFORM_QUALIFIERS.has(word));
  return namesPlatform ? stem : null;
}

function annotate(row: VersionLineInput): Annotated {
  const identity = versionIdentity(row.version, row.title);
  const token = identity?.token ?? null;
  const base = token ? (/^(\d+\.\d+\.\d+)/.exec(token)?.[1] ?? null) : null;
  const versionForSort = token ?? row.version;
  const stem = productLineStem(row.title, token ?? row.version);
  const time = row.publishedAt ? Date.parse(row.publishedAt) : NaN;
  return {
    ...row,
    identity,
    base,
    stem,
    lineKey: productLineKey(stem),
    prerelease: isPrereleaseVersion(token ?? row.version),
    sort: computeVersionSort(versionForSort),
    time: Number.isNaN(time) ? null : time,
    day: publishedDay(row.publishedAt),
  };
}

/**
 * Split a same-source candidate set into product lines.
 *
 * Platform stems each get their own bucket. Titles with no platform word
 * share one bucket, which is today's source+semver behavior (renamed App
 * Store names, "Navigation SDK" vs "Mapbox Navigation SDK"). A version-only
 * title joins that bucket when there is exactly one other line, so a
 * single-line source that sometimes drops the name still rolls up. It does
 * not join when several platforms are present — a bare version must not
 * bridge iOS and Server.
 */
function partitionByLine(members: Annotated[]): Annotated[][] {
  const platforms = new Map<string, Annotated[]>();
  const shared: Annotated[] = [];
  const plain: Annotated[] = [];
  for (const row of members) {
    if (row.lineKey) {
      const list = platforms.get(row.lineKey) ?? [];
      list.push(row);
      platforms.set(row.lineKey, list);
    } else if (row.stem) {
      shared.push(row);
    } else {
      plain.push(row);
    }
  }

  const groups: Annotated[][] = [...platforms.values()];
  if (shared.length > 0) groups.push(shared);
  if (plain.length === 0) return groups;
  if (groups.length === 1) {
    groups[0]!.push(...plain);
    return groups;
  }
  if (groups.length === 0) return [plain];
  return [...groups, plain];
}

function rcReason(base: string, part: Annotated[]): string {
  const line = part.find((row) => row.lineKey)?.lineKey;
  return line ? `version-line:rc:${base}:${line}` : `version-line:rc:${base}`;
}

function byCanonicalRank(a: Annotated, b: Annotated): number {
  if (a.sort && b.sort && a.sort !== b.sort) return a.sort < b.sort ? 1 : -1;
  if (a.sort && !b.sort) return -1;
  if (!a.sort && b.sort) return 1;
  if (b.content.length !== a.content.length) return b.content.length - a.content.length;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function spanWithin(rows: Annotated[], windowMs: number): boolean {
  const times = rows.map((r) => r.time).filter((t): t is number => t != null);
  if (times.length <= 1) return true;
  return Math.max(...times) - Math.min(...times) <= windowMs;
}

function emit(
  members: Annotated[],
  reason: string,
  assigned: Set<string>,
  rank: (rows: Annotated[]) => Annotated[],
): VersionLineCluster | null {
  const free = members.filter((m) => !assigned.has(m.id));
  if (free.length < 2) return null;
  const ordered = rank(free);
  const canonical = ordered[0];
  if (!canonical) return null;
  const coverageIds = ordered.slice(1).map((m) => m.id);
  if (coverageIds.length === 0) return null;
  assigned.add(canonical.id);
  for (const id of coverageIds) assigned.add(id);
  return { canonicalId: canonical.id, coverageIds, reason };
}

/**
 * Cluster a set of releases (one batch plus the nearby rows it might attach
 * to). Pure: same input → same output. Each release appears in at most one
 * cluster. Single-release groups are omitted.
 */
export function clusterVersionLines(rows: VersionLineInput[]): VersionLineCluster[] {
  if (rows.length < 2) return [];
  const annotated = rows.map(annotate);
  const assigned = new Set<string>();
  const clusters: VersionLineCluster[] = [];

  // Release candidates: same source, same semver core, same product line,
  // at least one prerelease. Rows with no platform stem keep the old key.
  const rcGroups = new Map<string, Annotated[]>();
  for (const row of annotated) {
    if (!row.base) continue;
    const key = `${row.sourceId}|${row.base}`;
    const list = rcGroups.get(key) ?? [];
    list.push(row);
    rcGroups.set(key, list);
  }
  for (const [key, members] of rcGroups) {
    const base = key.split("|")[1] ?? "";
    for (const part of partitionByLine(members)) {
      if (!part.some((m) => m.prerelease)) continue;
      if (!spanWithin(part, RC_WINDOW_MS)) continue;
      const cluster = emit(part, rcReason(base, part), assigned, (free) =>
        free.toSorted(byCanonicalRank),
      );
      if (cluster) clusters.push(cluster);
    }
  }

  // Backports: same source, same body, same product line, different semver
  // cores, within a few weeks. Identical notes on two platforms stay apart.
  const backportGroups = new Map<string, Annotated[]>();
  for (const row of annotated) {
    if (!row.bodyHash || !row.base || assigned.has(row.id)) continue;
    const key = `${row.sourceId}|${row.bodyHash}`;
    const list = backportGroups.get(key) ?? [];
    list.push(row);
    backportGroups.set(key, list);
  }
  for (const [, members] of backportGroups) {
    for (const part of partitionByLine(members)) {
      const bases = new Set(part.map((m) => m.base));
      if (bases.size < 2) continue;
      const dated = part.filter((m) => m.time != null);
      if (dated.length < 2) continue;
      const newest = Math.max(...dated.map((m) => m.time!));
      const windowed = part.filter((m) => m.time != null && newest - m.time! <= BACKPORT_WINDOW_MS);
      if (new Set(windowed.map((m) => m.base)).size < 2) continue;
      const cluster = emit(
        windowed,
        `version-line:backport:${[...new Set(windowed.map((m) => m.base))].toSorted().join("+")}`,
        assigned,
        (free) => free.toSorted(byCanonicalRank),
      );
      if (cluster) clusters.push(cluster);
    }
  }

  // Sibling packages: same version core, same body, same day, different package or source.
  const siblingGroups = new Map<string, Annotated[]>();
  for (const row of annotated) {
    if (!row.bodyHash || !row.base || !row.day || assigned.has(row.id)) continue;
    const key = `${row.day}|${row.base}|${row.bodyHash}`;
    const list = siblingGroups.get(key) ?? [];
    list.push(row);
    siblingGroups.set(key, list);
  }
  for (const [, members] of siblingGroups) {
    const sources = new Set(members.map((m) => m.sourceId));
    const packages = new Set(
      members.map((m) => m.identity?.packageName).filter((p): p is string => !!p),
    );
    if (sources.size < 2 && packages.size < 2) continue;
    const cluster = emit(members, `version-line:sibling:${members[0]!.base}`, assigned, (free) =>
      free.toSorted((a, b) => {
        if (b.content.length !== a.content.length) return b.content.length - a.content.length;
        if (a.prerelease !== b.prerelease) return a.prerelease ? 1 : -1;
        return a.id < b.id ? -1 : 1;
      }),
    );
    if (cluster) clusters.push(cluster);
  }

  return clusters;
}
