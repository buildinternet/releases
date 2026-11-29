import type { MetadataRoute } from "next";
import type { SitemapPayload } from "@buildinternet/releases-api-types";
import { orgMeetsIndexBar, productMeetsIndexBar } from "./index-policy";
import { getSourceDatasetPilot } from "./source-dataset-pilot";

type SitemapOrg = SitemapPayload["orgs"][number];

/**
 * Whether an org (and so its products and sources) belongs in the sitemap.
 * Same bar the pages use for `noindex` (`orgMeetsIndexBar`). A payload from an
 * API that predates the `releaseCount` / `hasOverview` fields keeps every org,
 * so a deploy-order gap can't empty the sitemap.
 */
export function orgInSitemap(org: SitemapOrg): boolean {
  if (org.releaseCount === undefined && org.hasOverview === undefined) return true;
  return orgMeetsIndexBar(org);
}

/**
 * Pure construction of the org sitemap entries from a `/v1/sitemap` payload.
 * Each org that clears the index bar emits its bare URL, which leads with the
 * org overview. The Overview and Sources tabs are `noindex` and omitted, as is
 * `/:org/releases` (a 308 to the bare URL). Only a real `lastActivity` drives
 * lastmod; no fabricated `now` fallback.
 */
export function buildOrgSitemapEntries(
  orgs: SitemapPayload["orgs"],
  baseUrl: string,
): MetadataRoute.Sitemap {
  return orgs.filter(orgInSitemap).flatMap((org) => {
    const lastModified = org.lastActivity ? new Date(org.lastActivity) : undefined;
    return [
      {
        url: `${baseUrl}/${org.slug}`,
        lastModified,
        changeFrequency: "daily" as const,
        priority: 0.8,
      },
    ];
  });
}

/**
 * Pure construction of the product sitemap entries from a `/v1/sitemap`
 * payload. Side-effect-free (no Next.js app imports) so it's unit testable apart
 * from the sitemap route.
 *
 * Products live at the bare `/{org}/{slug}`, except in the single-product
 * collapse: an org with fewer than two products has no product URLs (they 308
 * to `/{org}`, see `collapsesToOrg`). `data.products` holds visible products
 * only, the same set the page counts, so the sitemap and the redirect agree.
 * Products are listed only when their org clears the index bar
 * (`orgInSitemap`) and the product has enough releases of its own
 * (`productMeetsIndexBar`).
 *
 * Source histories in the dataset pilot are handled separately below.
 */
export function buildProductSitemapEntries(
  data: SitemapPayload,
  baseUrl: string,
): MetadataRoute.Sitemap {
  const indexedOrgs = new Set(data.orgs.filter(orgInSitemap).map((o) => o.slug));
  const productCountByOrg = new Map<string, number>();
  for (const p of data.products) {
    productCountByOrg.set(p.orgSlug, (productCountByOrg.get(p.orgSlug) ?? 0) + 1);
  }

  return data.products
    .filter(
      (p) =>
        indexedOrgs.has(p.orgSlug) &&
        (productCountByOrg.get(p.orgSlug) ?? 0) > 1 &&
        productMeetsIndexBar(p),
    )
    .map((p) => ({
      url: `${baseUrl}/${p.orgSlug}/${p.slug}`,
      // The product page leads with its newest release, so that release's date
      // is when the page last changed. Omitted when unknown, never faked.
      lastModified: releaseLastModified(p.latestDate),
      changeFrequency: "daily",
      priority: 0.7,
    }));
}

/**
 * A release date as a sitemap lastmod. Drops values that don't parse and
 * future-dated releases (an announced launch date is not a page change), so a
 * bad upstream date can't push a lastmod Google would learn to distrust.
 */
export function releaseLastModified(
  value: string | null | undefined,
  now: Date = new Date(),
): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date > now) return undefined;
  return date;
}

/** Only public source histories selected for the dataset pilot are submitted.
 * The API sitemap excludes hidden/on-demand sources and organizations. */
export function buildSourceDatasetSitemapEntries(
  data: SitemapPayload,
  baseUrl: string,
): MetadataRoute.Sitemap {
  const indexedOrgs = new Set(data.orgs.filter(orgInSitemap).map((org) => org.slug));
  const productPaths = new Set(
    data.products.map((product) => `${product.orgSlug}/${product.slug}`),
  );
  return data.sources
    .filter(
      (source) =>
        indexedOrgs.has(source.orgSlug) &&
        (source.dataset === undefined
          ? getSourceDatasetPilot(source.orgSlug, source.slug, { id: source.id })
          : source.dataset) &&
        !productPaths.has(`${source.orgSlug}/${source.slug}`),
    )
    .map((source) => ({
      url: `${baseUrl}/${source.orgSlug}/${source.slug}`,
      // Publication dates and polling timestamps are not dataset modifications.
      changeFrequency: "daily",
      priority: 0.6,
    }));
}
