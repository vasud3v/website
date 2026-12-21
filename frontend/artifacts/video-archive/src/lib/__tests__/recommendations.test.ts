import { describe, expect, it } from "vitest";
import { rankRelatedVideos, type RecommendationCandidate } from "../recommendations";

const v = (o: Partial<RecommendationCandidate> & { id: string }): RecommendationCandidate => ({
  id: o.id,
  title: o.title ?? `video ${o.id}`,
  source_site: o.source_site ?? null,
  tags: o.tags ?? [],
  categories: o.categories ?? [],
  actors: o.actors ?? [],
  scraped_at: o.scraped_at ?? null,
  views_count: o.views_count ?? 0,
});

describe("rankRelatedVideos — isolation", () => {
  it("keeps recommendations in the current item's category, even when an unrelated one scores higher on tags", () => {
    const current = v({ id: "cur", title: "chinese a", categories: ["chinese"], source_site: "sstp" });
    const sameCat = v({ id: "c1", title: "chinese b", categories: ["chinese"], source_site: "sstp", tags: ["x"] });
    const otherCat = v({ id: "o1", title: "western thing", categories: ["western"], source_site: "sstp", tags: ["x", "y", "z"] });
    const out = rankRelatedVideos(current, [otherCat, sameCat], 1);
    expect(out.map((x) => x.id)).toEqual(["c1"]);
  });

  it("fills past the category when there aren't enough same-category items", () => {
    const current = v({ id: "cur", categories: ["chinese"], source_site: "sstp" });
    const sameCat = v({ id: "c1", categories: ["chinese"], source_site: "sstp" });
    const otherCat = v({ id: "o1", categories: ["western"], source_site: "sstp" });
    const out = rankRelatedVideos(current, [sameCat, otherCat], 5);
    expect(out.map((x) => x.id)).toEqual(["c1", "o1"]);
  });
});

describe("rankRelatedVideos — quality of the list", () => {
  it("excludes the current id and collapses mirrored duplicate titles", () => {
    const current = v({ id: "cur", title: "Same Clip Here", categories: ["x"] });
    const dup = v({ id: "dup", title: "same clip here!!", categories: ["x"] });
    const real = v({ id: "real", title: "another clip", categories: ["x"] });
    const out = rankRelatedVideos(current, [dup, real], 8);
    expect(out.map((x) => x.id)).toEqual(["real"]);
  });

  it("prefers rare shared tags over generic ones", () => {
    const current = v({ id: "cur", tags: ["rare", "common"], categories: ["x"] });
    const sharedRare = v({ id: "r", tags: ["rare"], categories: ["x"] });
    const sharedCommon = v({ id: "c", tags: ["common"], categories: ["x"] });
    const pool = [sharedCommon, sharedRare, ...Array.from({ length: 10 }, (_, i) => v({ id: `g${i}`, tags: ["common"], categories: ["x"] }))];
    const out = rankRelatedVideos(current, pool, 2);
    expect(out[0]!.id).toBe("r");
  });

  it("respects excludeIds", () => {
    const current = v({ id: "cur", categories: ["x"] });
    const a = v({ id: "a", categories: ["x"] });
    const b = v({ id: "b", categories: ["x"] });
    const out = rankRelatedVideos(current, [a, b], 8, { excludeIds: ["a"] });
    expect(out.map((x) => x.id)).toEqual(["b"]);
  });
});
