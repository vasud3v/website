import { describe, expect, it } from "vitest";
import {
  deriveServers,
  detectHostLabel,
  iframeReferrerPolicy,
  isEmbedUrl,
  normalizeAnonMP4Url,
  normalizeDroploadUrl,
  normalizeLuluStreamUrl,
  normalizeVideoServerUrl,
  normalizeVikingFileUrl,
} from "../video-hosts";

describe("detectHostLabel", () => {
  it.each([
    ["https://peeplayer.com/e/AbCdEf123", "PeeStream"],
    ["https://peestream.com/v/AbCdEf123", "PeeStream"],
    ["https://vidara.to/e/9BSb2x6aUGAlC", "Vidara"],
    ["https://uqload.vc/embed-7nq5iv71pob4.html", "Uqload"],
    ["https://streamasia.live/e/vid_7c6fyktu", "AsiaStream"],
    ["https://dropload.io/e/abc1234", "Dropload"],
    ["https://dropload.tv/abc1234", "Dropload"],
    ["https://dr0pstream.com/d/abc1234", "Dropload"],
    ["https://anonmp4.com/embed/abc1234", "AnonMP4"],
    ["https://anonmp4.to/v/abc1234", "AnonMP4"],
    ["https://fileditchvids.st/alpha27/a3f9c1b2d4e5f6071829/sample.mp4", "FileDitch"],
    ["https://new.fileditch.com/d/abc1234", "FileDitch"],
    ["https://streamain.com/en/AbC123/watch", "Streamain"],
    ["https://lulustream.com/e/abc1234", "LuluStream"],
    ["https://streamtape.com/v/abc", "Streamtape"],
    ["https://unknown-mirror.xyz/play/abc", "unknown-mirror.xyz"],
  ])("%s -> %s", (url, expected) => {
    expect(detectHostLabel(url)).toBe(expected);
  });
});

describe("normalizeDroploadUrl", () => {
  it.each([
    ["https://dropload.io/d/3abcDEF_123", "https://dropload.io/e/3abcDEF_123"],
    ["https://dropload.tv/e/3abcDEF_123", "https://dropload.tv/e/3abcDEF_123"],
    ["https://dropload.io/3abcDEF_123", "https://dropload.io/e/3abcDEF_123"],
    ["https://dropload.io/3abcDEF_123.html", "https://dropload.io/e/3abcDEF_123"],
    ["https://dropload.io/embed-3abcDEF_123.html", "https://dropload.io/e/3abcDEF_123"],
    ["https://dr0pstream.com/d/xyz9876", "https://dr0pstream.com/e/xyz9876"],
  ])("normalizes %s to embed player %s", (input, expected) => {
    expect(normalizeDroploadUrl(input)).toBe(expected);
  });

  it("leaves non-dropload urls untouched", () => {
    expect(normalizeDroploadUrl("https://example.com/d/12345")).toBe("https://example.com/d/12345");
  });
});

describe("normalizeAnonMP4Url", () => {
  it.each([
    ["https://anonmp4.com/v/abcd1234", "https://anonmp4.com/embed/abcd1234"],
    ["https://anonmp4.com/embed/abcd1234", "https://anonmp4.com/embed/abcd1234"],
    ["https://anonmp4.to/abcd1234", "https://anonmp4.to/embed/abcd1234"],
    ["https://anonmp4.com/e/abcd1234", "https://anonmp4.com/embed/abcd1234"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeAnonMP4Url(input)).toBe(expected);
  });

  it("leaves non-anonmp4 urls untouched", () => {
    expect(normalizeAnonMP4Url("https://example.com/v/1234")).toBe("https://example.com/v/1234");
  });
});

describe("normalizeLuluStreamUrl", () => {
  it("converts LuluStream and LuluVDO links to /embed/{code}", () => {
    expect(normalizeLuluStreamUrl("https://lulustream.com/e/abcd123")).toBe("https://lulustream.com/embed/abcd123");
    expect(normalizeLuluStreamUrl("https://luluvdo.com/xyz9876.html")).toBe("https://lulustream.com/embed/xyz9876");
  });
});

describe("normalizeVikingFileUrl", () => {
  it("keeps the canonical /f/{code} watch page", () => {
    expect(normalizeVikingFileUrl("https://vikingfile.com/f/wR3fvsPvHJ")).toBe(
      "https://vikingfile.com/f/wR3fvsPvHJ",
    );
  });

  it("collapses rotated leetspeak mirrors back to vikingfile.com", () => {
    expect(normalizeVikingFileUrl("https://vik1ngf1le.online/f/wR3fvsPvHJ")).toBe(
      "https://vikingfile.com/f/wR3fvsPvHJ",
    );
  });

  it("leaves other hosts untouched", () => {
    expect(normalizeVikingFileUrl("https://voe.sx/e/abc123")).toBe("https://voe.sx/e/abc123");
  });
});

describe("isEmbedUrl", () => {
  it("recognizes dropload as embed-friendly and anonmp4 as link-only due to cross-site session auth", () => {
    expect(isEmbedUrl("https://dropload.io/e/12345678")).toBe(true);
    expect(isEmbedUrl("https://peeplayer.com/e/AbCdEf123")).toBe(true);
    expect(isEmbedUrl("https://anonmp4.com/embed/12345678")).toBe(false);
    expect(isEmbedUrl("https://dr0pstream.com/e/12345678")).toBe(true);
  });

  it("treats fileditch and streamain as link-only hosts", () => {
    expect(isEmbedUrl("https://fileditchvids.st/alpha27/a3f9c1b2d4e5f6071829/sample.mp4")).toBe(false);
    expect(isEmbedUrl("https://streamain.com/en/AbC123/watch")).toBe(false);
  });

  it("treats VikingFile's /f/ watch page as link-only (full webpage, no video-only embed)", () => {
    expect(isEmbedUrl("https://vikingfile.com/f/wR3fvsPvHJ")).toBe(false);
    expect(isEmbedUrl("https://vik1ngf1le.online/f/wR3fvsPvHJ")).toBe(false);
  });

  it("recognizes path-based embed indicators", () => {
    expect(isEmbedUrl("https://streamtape.com/e/abc1234")).toBe(true);
    expect(isEmbedUrl("https://example.org/embed/abc1234")).toBe(true);
  });

  it("returns false for non-embed links", () => {
    expect(isEmbedUrl("https://example.com/download/file.zip")).toBe(false);
  });
});

describe("deriveServers", () => {
  it("derives a link server for VikingFile links so the full website is not iframed", () => {
    const servers = deriveServers(null, {
      VikingFile: "https://vikingfile.com/f/wR3fvsPvHJ",
    });
    expect(servers).toEqual([
      {
        label: "VikingFile",
        src: "https://vikingfile.com/f/wR3fvsPvHJ",
        type: "link",
      },
    ]);
  });

  it("labels a rotated VikingFile mirror as VikingFile", () => {
    expect(detectHostLabel("https://vik1ngf1le.online/f/wR3fvsPvHJ")).toBe("VikingFile");
  });

  it("normalizes streamtape /v/ watch links to /e/ embed player", () => {
    expect(normalizeVideoServerUrl("https://streamtape.com/v/abc1234/video.mp4")).toBe(
      "https://streamtape.com/e/abc1234/video.mp4",
    );
  });

  it("derives embed iframe server for dropload links", () => {
    const servers = deriveServers(null, {
      "Dropload": "https://dropload.io/d/abc12345",
    });
    expect(servers).toEqual([
      {
        label: "Dropload",
        src: "https://dropload.io/e/abc12345",
        type: "iframe",
      },
    ]);
  });

  it("derives link server for anonmp4 links due to cross-site cookie ticket auth", () => {
    const servers = deriveServers(null, {
      "AnonMP4": "https://anonmp4.com/v/xyz98765",
    });
    expect(servers).toEqual([
      {
        label: "AnonMP4",
        src: "https://anonmp4.com/embed/xyz98765",
        type: "link",
      },
    ]);
  });

  it("derives both embedUrl and mirror links, prioritizing in-page iframe servers", () => {
    const servers = deriveServers("https://dropload.io/abc12345", {
      "Mirror 1": "https://anonmp4.to/v/secret99",
      "Mirror 2": "https://dropload.io/e/abc12345",
    });
    expect(servers.length).toBe(2);
    // Dropload (type: iframe) is sorted first!
    expect(servers[0].src).toBe("https://dropload.io/e/abc12345");
    expect(servers[0].type).toBe("iframe");
    // AnonMP4 (type: link) is sorted second!
    expect(servers[1].src).toBe("https://anonmp4.to/embed/secret99");
    expect(servers[1].type).toBe("link");
  });

  it("routes AnonDrop and MewPocket links through /api/player as iframe servers", () => {
    const servers = deriveServers(null, {
      "AnonDrop": "https://anondrop.net/abc123",
      "MewPocket": "https://mew-pocket.de5.net/files/sample.mp4",
    });
    expect(servers).toEqual([
      {
        label: "AnonDrop",
        src: "/api/player?url=https%3A%2F%2Fanondrop.net%2Fabc123",
        type: "iframe",
      },
      {
        label: "MewPocket",
        src: "/api/player?url=https%3A%2F%2Fmew-pocket.de5.net%2Ffiles%2Fsample.mp4",
        type: "iframe",
      },
    ]);
  });
});

describe("iframeReferrerPolicy", () => {
  it.each([
    ["https://anonmp4.com/embed/abc1234", "origin"],
    ["https://anonmp4.to/embed/xyz9876", "origin"],
    ["https://seeks.cloud/e/abc123", "origin"],
    ["https://embedseek.com/e/abc123", "origin"],
    ["https://upns.io/e/abc123", "origin"],
    ["https://vidara.so/e/abc123", "origin"],
  ])("%s -> origin (ticket-auth host)", (url, expected) => {
    expect(iframeReferrerPolicy(url)).toBe(expected);
  });

  it.each([
    ["https://dropload.io/e/abc1234", "no-referrer"],
    ["https://streamtape.com/v/abc", "no-referrer"],
    ["https://lulustream.com/embed/abc", "no-referrer"],
    ["https://dood.to/e/abc", "no-referrer"],
    ["https://mixdrop.ag/e/abc", "no-referrer"],
    ["https://example.com/player/abc", "no-referrer"],
  ])("%s -> no-referrer (privacy-first default)", (url, expected) => {
    expect(iframeReferrerPolicy(url)).toBe(expected);
  });

  it("returns no-referrer for invalid/empty url", () => {
    expect(iframeReferrerPolicy("not-a-url")).toBe("no-referrer");
    expect(iframeReferrerPolicy("")).toBe("no-referrer");
  });
});
