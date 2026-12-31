import { describe, expect, it } from "vitest";
import {
  extractTimecodeSegments,
  extractTimestampedMoments,
  formatTimecode,
  parseTimecode,
} from "../timecode";

describe("timecode helpers", () => {
  it("parses and formats timecodes", () => {
    expect(parseTimecode("1:23")).toBe(83);
    expect(parseTimecode("01:02:03")).toBe(3723);
    expect(parseTimecode("0:00")).toBe(0);
    expect(parseTimecode("12:60")).toBeNull();
    expect(parseTimecode("1:23:4")).toBeNull();
    expect(formatTimecode(83)).toBe("1:23");
    expect(formatTimecode(3723)).toBe("1:02:03");
  });

  it("splits text into clickable timecode segments with boundaries", () => {
    expect(extractTimecodeSegments("omg 1:23 here", { durationSec: 400 })).toEqual([
      { type: "text", text: "omg " },
      { type: "timecode", text: "1:23", seconds: 83 },
      { type: "text", text: " here" },
    ]);
    expect(extractTimecodeSegments("12:60 1:23:4 1234:56 T01:02:03", { durationSec: 4000 })).toEqual([
      { type: "text", text: "12:60 1:23:4 1234:56 T01:02:03" },
    ]);
  });

  it("leaves timestamps beyond the recording duration as plain text", () => {
    expect(extractTimecodeSegments("at 3:30", { durationSec: 200 })).toEqual([
      { type: "text", text: "at 3:30" },
    ]);
    expect(extractTimecodeSegments("at 3:19", { durationSec: 200 })[1]).toEqual({
      type: "timecode",
      text: "3:19",
      seconds: 199,
    });
  });

  it("builds a ranked chronological moment reel from comments", () => {
    const moments = extractTimestampedMoments(
      [
        { id: 1, author: "a", content: "omg 2:00", likes: 10 },
        { id: 2, author: "b", content: "5:00 nice", likes: 1 },
        { id: 3, author: "c", content: "also 2:03 wow", likes: 3 },
        { id: 4, author: "d", content: "4:00 insane", likes: 8 },
        { id: 5, author: "e", content: "1:00 deleted", likes: 99, deleted: true },
        {
          id: 6,
          author: "f",
          content: "reply",
          likes: 2,
          replies: [{ id: 7, author: "g", content: "check 1:30", likes: 2 }],
        },
      ],
      { durationSec: 600, limit: 3 },
    );
    expect(moments.map((m) => m.label)).toEqual(["1:30", "2:00", "4:00"]);
    expect(moments[1].commentId).toBe(1);
    expect(moments[1].likes).toBe(10);
    expect(moments[0].seconds).toBe(90);
  });

  it("returns an empty moment list when no valid timecodes exist", () => {
    expect(extractTimestampedMoments([{ id: 1, author: "a", content: "no times", likes: 5 }])).toEqual([]);
  });
});
