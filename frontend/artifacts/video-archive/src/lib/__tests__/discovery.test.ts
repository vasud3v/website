import { describe, expect, it } from "vitest";
import {
  diversifyRecordings,
  excludeAlreadyShown,
  recordingTitleKey,
  type DiscoveryItem,
} from "../discovery";

const rec = (o: Partial<DiscoveryItem> & { id: string }): DiscoveryItem => ({
  id: o.id,
  username: o.username ?? "performer_a",
  room_title: o.room_title ?? null,
  filename: o.filename ?? `clip-${o.id}.mp4`,
});

describe("recordingTitleKey", () => {
  it("normalises punctuation, case and the file extension", () => {
    expect(recordingTitleKey({ id: "1", room_title: "Late Night — Stream!!" }))
      .toBe("late night stream");
    expect(recordingTitleKey({ id: "1", filename: "Miss-Anupriya_2026-11-30_22-15-00.mp4" }))
      .toBe("miss anupriya 2026 11 30 22 15 00");
  });

  it("returns an empty key for missing or too-short titles", () => {
    expect(recordingTitleKey({ id: "1" })).toBe("");
    expect(recordingTitleKey({ id: "1", room_title: "hi" })).toBe("");
    expect(recordingTitleKey(null)).toBe("");
  });
});

describe("diversifyRecordings", () => {
  it("caps how many recordings one performer can take", () => {
    const rows = [
      rec({ id: "a1", username: "alice" }),
      rec({ id: "a2", username: "alice" }),
      rec({ id: "a3", username: "alice" }),
      rec({ id: "b1", username: "bob" }),
    ];
    const out = diversifyRecordings(rows, 3, { maxPerPerformer: 2 });
    expect(out.map((r) => r.id)).toEqual(["a1", "a2", "b1"]);
  });

  it("backfills from the overflow so the rail still fills up", () => {
    const rows = [
      rec({ id: "a1", username: "alice" }),
      rec({ id: "a2", username: "alice" }),
      rec({ id: "a3", username: "alice" }),
      rec({ id: "a4", username: "alice" }),
    ];
    const out = diversifyRecordings(rows, 4, { maxPerPerformer: 1 });
    expect(out.map((r) => r.id)).toEqual(["a1", "a2", "a3", "a4"]);
  });

  it("drops duplicate ids and mirrored titles", () => {
    const rows = [
      rec({ id: "a1", room_title: "Same Stream Tonight" }),
      rec({ id: "a1", room_title: "Same Stream Tonight" }),
      rec({ id: "a2", username: "bob", room_title: "Same Stream Tonight!!" }),
      rec({ id: "a3", username: "carol", room_title: "Something Else Entirely" }),
    ];
    const out = diversifyRecordings(rows, 8);
    expect(out.map((r) => r.id)).toEqual(["a1", "a3"]);
  });

  it("never returns more than the requested limit", () => {
    const rows = Array.from({ length: 20 }, (_, i) => rec({ id: `r${i}`, username: `user${i}` }));
    expect(diversifyRecordings(rows, 5)).toHaveLength(5);
    expect(diversifyRecordings(rows, 0)).toEqual([]);
  });
});

describe("excludeAlreadyShown", () => {
  it("removes ids and titles already on screen", () => {
    const onScreen = [
      rec({ id: "a1", room_title: "Already Up Here" }),
      "a2",
    ];
    const rows = [
      rec({ id: "a1", room_title: "Already Up Here" }),
      rec({ id: "a2" }),
      rec({ id: "a3", room_title: "already up here" }),
      rec({ id: "a4", room_title: "brand new clip" }),
    ];
    const out = excludeAlreadyShown(rows, onScreen);
    expect(out.map((r) => r.id)).toEqual(["a4"]);
  });

  it("is a no-op for an empty exclude list", () => {
    const rows = [rec({ id: "a1" }), rec({ id: "a2" })];
    expect(excludeAlreadyShown(rows, [])).toHaveLength(2);
  });
});
