import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isNotificationType, NOTIFICATION_TYPES } from "../notification-types.js";

/**
 * The three notification type lists ship in separate bundles (Express API,
 * Cloudflare worker, SPA) and cannot share a module at runtime. This contract
 * test fails the build when they drift, so a new event type cannot silently
 * degrade to the generic "Archive update" fallback in the UI.
 */

const here = dirname(fileURLToPath(import.meta.url));
const videoArchiveRoot = resolve(here, "../../../../video-archive");

function read(file: string): string {
  return readFileSync(resolve(videoArchiveRoot, file), "utf8");
}

function parseLiteralList(source: string, label: string): string[] {
  const match = source.match(/NOTIFICATION_TYPES\s*=\s*\[([\s\S]*?)\]/);
  if (!match) throw new Error(`could not find NOTIFICATION_TYPES in ${label}`);
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

describe("notification type contract", () => {
  it("uses the same list in the API, the worker and the SPA", () => {
    const worker = parseLiteralList(read("public/_worker.js"), "public/_worker.js");
    const spa = parseLiteralList(read("src/lib/notification-types.ts"), "src/lib/notification-types.ts");

    expect(worker).toEqual([...NOTIFICATION_TYPES]);
    expect(spa).toEqual([...NOTIFICATION_TYPES]);
  });

  it("recognises every known type and rejects anything else", () => {
    for (const type of NOTIFICATION_TYPES) {
      expect(isNotificationType(type)).toBe(true);
    }
    expect(isNotificationType("recording_deleted")).toBe(false);
    expect(isNotificationType(undefined)).toBe(false);
    expect(isNotificationType(42)).toBe(false);
  });

  it("keeps the worker accepting only the shared types", () => {
    // Guards against the worker's notification preference route drifting to an
    // older list (that mismatch silently dropped preferences).
    const worker = read("public/_worker.js");
    expect(worker).toContain("NOTIFICATION_TYPES.includes");
  });
});
