import { describe, expect, it } from "bun:test";
import {
  clusterVersionLines,
  productLineStem,
  type VersionLineInput,
} from "./version-line-cluster.js";

const NOTES = `Fixed the worker retry loop when a poll overlaps a deployment.

- The scheduler now waits for in-flight activities before swapping versions.
- Added a metric for skipped heartbeats so a quiet worker is visible.
`;

function row(partial: Partial<VersionLineInput> & Pick<VersionLineInput, "id">): VersionLineInput {
  return {
    sourceId: "src_main",
    version: null,
    title: partial.id,
    content: NOTES,
    publishedAt: "2026-10-14T00:00:00.000Z",
    bodyHash: "hash-notes",
    ...partial,
  };
}

describe("clusterVersionLines", () => {
  it("links a release candidate to the stable release on the same source", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_rc",
        version: "1.2.0-rc.1",
        title: "1.2.0-rc.1",
        publishedAt: "2026-10-01T00:00:00.000Z",
      }),
      row({
        id: "rel_stable",
        version: "1.2.0",
        title: "1.2.0",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([
      {
        canonicalId: "rel_stable",
        coverageIds: ["rel_rc"],
        reason: "version-line:rc:1.2.0",
      },
    ]);
  });

  it("does not link unrelated releases that share a day", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_a",
        version: "1.2.0",
        title: "Scheduler",
        content: NOTES,
        bodyHash: "hash-a",
      }),
      row({
        id: "rel_b",
        version: "2.0.0",
        title: "Pricing",
        content:
          "Pricing moved to usage-based billing for the enterprise plan and the self-serve tier.",
        bodyHash: "hash-b",
      }),
    ]);
    expect(clusters).toEqual([]);
  });

  it("links a backport of the same notes onto the higher version line", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_old",
        version: "1.26.3",
        title: "1.26.3",
        publishedAt: "2026-10-12T00:00:00.000Z",
      }),
      row({
        id: "rel_new",
        version: "1.27.2",
        title: "1.27.2",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.canonicalId).toBe("rel_new");
    expect(clusters[0]!.coverageIds).toEqual(["rel_old"]);
    expect(clusters[0]!.reason).toBe("version-line:backport:1.26.3+1.27.2");
  });

  it("leaves the same notes alone when the versions are months apart", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_old",
        version: "1.26.3",
        title: "1.26.3",
        publishedAt: "2026-01-01T00:00:00.000Z",
      }),
      row({
        id: "rel_new",
        version: "1.27.2",
        title: "1.27.2",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([]);
  });

  it("links sibling packages that ship the same notes on the same day", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_go",
        sourceId: "src_go",
        version: "1.27.2",
        title: "go-sdk 1.27.2",
        content: NOTES + "\nGo client extras.",
      }),
      row({
        id: "rel_py",
        sourceId: "src_py",
        version: "1.27.2",
        title: "python-sdk 1.27.2",
        content: NOTES,
      }),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.canonicalId).toBe("rel_go");
    expect(clusters[0]!.coverageIds).toEqual(["rel_py"]);
    expect(clusters[0]!.reason).toBe("version-line:sibling:1.27.2");
  });

  it("rolls a prerelease under the stable release of the same platform only", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_ios",
        version: "1.0.0",
        title: "Rex for iOS 1.0.0",
        content: "iOS stable notes that are long enough to stand alone.",
        bodyHash: "hash-ios",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
      row({
        id: "rel_ios_pre",
        version: "1.0.0-preview.2",
        title: "Rex for iOS 1.0.0-preview.2",
        content: "iOS preview notes.",
        bodyHash: "hash-ios-pre",
        publishedAt: "2026-10-10T00:00:00.000Z",
      }),
      row({
        id: "rel_ios_next",
        version: "1.0.1",
        title: "Rex for iOS 1.0.1",
        content: "iOS 1.0.1 notes.",
        bodyHash: "hash-ios-next",
        publishedAt: "2026-10-20T00:00:00.000Z",
      }),
      row({
        id: "rel_ios_next_pre",
        version: "1.0.1-preview.2301",
        title: "Rex for iOS 1.0.1-preview.2301",
        content: "iOS 1.0.1 preview notes.",
        bodyHash: "hash-ios-next-pre",
        publishedAt: "2026-10-18T00:00:00.000Z",
      }),
      row({
        id: "rel_mac",
        version: "1.0.0-preview.3",
        title: "Rex for Mac 1.0.0-preview.3",
        content: "Mac preview notes.",
        bodyHash: "hash-mac",
        publishedAt: "2026-10-12T00:00:00.000Z",
      }),
      row({
        id: "rel_server",
        version: "1.0.0",
        title: "Rex Server 1.0.0",
        content: "Server stable notes.",
        bodyHash: "hash-server",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
      row({
        id: "rel_server_pre",
        version: "1.0.0-preview.1",
        title: "Rex Server 1.0.0-preview.1",
        content: "Server preview notes.",
        bodyHash: "hash-server-pre",
        publishedAt: "2026-10-08T00:00:00.000Z",
      }),
      row({
        id: "rel_win_new",
        version: "0.1.1-preview.49",
        title: "Rex for Windows 0.1.1-preview.49",
        content: "Windows preview notes.",
        bodyHash: "hash-win",
        publishedAt: "2026-10-11T00:00:00.000Z",
      }),
      row({
        id: "rel_win_old",
        version: "0.1.1-preview.48",
        title: "Rex for Windows 0.1.1-preview.48",
        content: "Older Windows preview notes.",
        bodyHash: "hash-win-old",
        publishedAt: "2026-10-09T00:00:00.000Z",
      }),
      row({
        id: "rel_bare",
        version: "1.0.0-rc.1",
        title: "1.0.0-rc.1",
        content: "Untitled candidate.",
        bodyHash: "hash-bare",
        publishedAt: "2026-10-07T00:00:00.000Z",
      }),
    ]);

    const byCanonical = new Map(clusters.map((cluster) => [cluster.canonicalId, cluster]));
    expect(byCanonical.get("rel_ios")).toEqual({
      canonicalId: "rel_ios",
      coverageIds: ["rel_ios_pre"],
      reason: "version-line:rc:1.0.0:rex ios",
    });
    expect(byCanonical.get("rel_ios_next")).toEqual({
      canonicalId: "rel_ios_next",
      coverageIds: ["rel_ios_next_pre"],
      reason: "version-line:rc:1.0.1:rex ios",
    });
    expect(byCanonical.get("rel_server")).toEqual({
      canonicalId: "rel_server",
      coverageIds: ["rel_server_pre"],
      reason: "version-line:rc:1.0.0:rex server",
    });
    expect(byCanonical.get("rel_win_new")).toEqual({
      canonicalId: "rel_win_new",
      coverageIds: ["rel_win_old"],
      reason: "version-line:rc:0.1.1:rex windows",
    });
    expect(clusters).toHaveLength(4);
    const memberIds = clusters.flatMap((cluster) => [cluster.canonicalId, ...cluster.coverageIds]);
    expect(memberIds).not.toContain("rel_mac");
    expect(memberIds).not.toContain("rel_bare");
  });

  it("ignores a platform prefix on the version field and still splits on the title", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_ios",
        version: "ios-1.0.0",
        title: "Rex for iOS 1.0.0",
        bodyHash: "hash-ios",
      }),
      row({
        id: "rel_ios_pre",
        version: "ios-1.0.0-preview.1",
        title: "Rex for iOS 1.0.0-preview.1",
        bodyHash: "hash-ios-pre",
        publishedAt: "2026-10-01T00:00:00.000Z",
      }),
      row({
        id: "rel_server",
        version: "server-1.0.0",
        title: "Rex Server 1.0.0",
        bodyHash: "hash-server",
      }),
      row({
        id: "rel_server_pre",
        version: "server@1.0.0-preview.3",
        title: "Rex Server 1.0.0-preview.3",
        bodyHash: "hash-server-pre",
        publishedAt: "2026-10-02T00:00:00.000Z",
      }),
    ]);
    const byCanonical = new Map(clusters.map((cluster) => [cluster.canonicalId, cluster]));
    expect(byCanonical.get("rel_ios")?.coverageIds).toEqual(["rel_ios_pre"]);
    expect(byCanonical.get("rel_server")?.coverageIds).toEqual(["rel_server_pre"]);
    expect(clusters).toHaveLength(2);
  });

  it("keeps a single-line SDK rollup when the release name gains or drops a vendor prefix", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_stable",
        version: "v3.35.0",
        title: "Navigation SDK v3.35.0",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
      row({
        id: "rel_rc",
        version: "v3.35.0-rc.1",
        title: "Navigation SDK v3.35.0-rc.1",
        publishedAt: "2026-10-01T00:00:00.000Z",
      }),
      row({
        id: "rel_beta",
        version: "v3.35.0-beta.1",
        title: "Mapbox Navigation SDK v3.35.0-beta.1",
        publishedAt: "2026-09-20T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([
      {
        canonicalId: "rel_stable",
        coverageIds: ["rel_rc", "rel_beta"],
        reason: "version-line:rc:3.35.0",
      },
    ]);
  });

  it("keeps an App Store rename on one semver core in a single rollup", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_stable",
        version: "11.2646.0",
        title: "Shopify: Sell. Run a business. 11.2646.0",
        publishedAt: "2026-11-18T00:00:00.000Z",
      }),
      row({
        id: "rel_rc",
        version: "11.2646.0-rc.1",
        title: "Shopify: Ecommerce business 11.2646.0-rc.1",
        publishedAt: "2026-11-10T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([
      {
        canonicalId: "rel_stable",
        coverageIds: ["rel_rc"],
        reason: "version-line:rc:11.2646.0",
      },
    ]);
  });

  it("links a version-only candidate to the one platform the stable release names", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_stable",
        version: "2.0.0",
        title: "Acme for iOS 2.0.0",
      }),
      row({
        id: "rel_rc",
        version: "2.0.0-rc.1",
        title: "2.0.0-rc.1",
        publishedAt: "2026-10-01T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([
      {
        canonicalId: "rel_stable",
        coverageIds: ["rel_rc"],
        reason: "version-line:rc:2.0.0:acme ios",
      },
    ]);
  });

  it("backports same-day notes across a renamed App Store title", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_new",
        version: "11.2646.0",
        title: "Shopify: Sell. Run a business. 11.2646.0",
        publishedAt: "2026-11-18T00:00:00.000Z",
      }),
      row({
        id: "rel_old",
        version: "10.2638.0",
        title: "Shopify: Ecommerce business 10.2638.0",
        publishedAt: "2026-11-04T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.canonicalId).toBe("rel_new");
    expect(clusters[0]!.coverageIds).toEqual(["rel_old"]);
    expect(clusters[0]!.reason).toBe("version-line:backport:10.2638.0+11.2646.0");
  });

  it("backports notes on one desktop line and not across platforms", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_desk_new",
        version: "4.53.292",
        title: "Slack for Desktop 4.53.292",
        publishedAt: "2026-11-18T00:00:00.000Z",
      }),
      row({
        id: "rel_desk_old",
        version: "4.53.287",
        title: "Slack for Desktop 4.53.287",
        publishedAt: "2026-11-10T00:00:00.000Z",
      }),
      row({
        id: "rel_ios",
        version: "4.53.100",
        title: "Slack for iOS 4.53.100",
        publishedAt: "2026-11-12T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([
      {
        canonicalId: "rel_desk_new",
        coverageIds: ["rel_desk_old"],
        reason: "version-line:backport:4.53.287+4.53.292",
      },
    ]);
  });

  it("does not backport identical notes from one platform onto another", () => {
    const clusters = clusterVersionLines([
      row({
        id: "rel_ios",
        version: "1.2.0",
        title: "Rex for iOS 1.2.0",
        publishedAt: "2026-10-14T00:00:00.000Z",
      }),
      row({
        id: "rel_server",
        version: "1.3.0",
        title: "Rex Server 1.3.0",
        publishedAt: "2026-10-12T00:00:00.000Z",
      }),
    ]);
    expect(clusters).toEqual([]);
  });
});

describe("productLineStem", () => {
  it("drops version, prerelease, and build tokens and keeps the platform", () => {
    expect(productLineStem("Rex for iOS 1.0.1-preview.2301", "1.0.1-preview.2301")).toBe("rex ios");
    expect(productLineStem("Rex Server 0.1.0-e6592f7", "0.1.0-e6592f7")).toBe("rex server");
    expect(productLineStem("Rex for Windows 0.1.1-preview.49", "0.1.1-preview.49")).toBe(
      "rex windows",
    );
    expect(productLineStem("Navigation SDK v3.35.0-rc.1", "v3.35.0-rc.1")).toBe("navigation sdk");
    expect(productLineStem("Slack for Desktop 4.53.292", "4.53.292")).toBe("slack desktop");
    expect(productLineStem("1.2.0-rc.1", "1.2.0-rc.1")).toBeNull();
    expect(productLineStem("Released 1.2.0", "1.2.0")).toBeNull();
  });
});
