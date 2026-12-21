import { describe, expect, it } from "vitest";
import {
  defaultNotificationPrefs,
  mergeNotificationPrefs,
} from "../notification-prefs.js";
import { NOTIFICATION_TYPES } from "../notification-types.js";

describe("notification preferences", () => {
  it("defaults every known type to enabled, in-app only", () => {
    const prefs = defaultNotificationPrefs();
    for (const type of NOTIFICATION_TYPES) {
      expect(prefs[type]).toEqual({ enabled: true, email_enabled: false });
    }
  });

  it("merges partial metadata without dropping other types", () => {
    const prefs = mergeNotificationPrefs(defaultNotificationPrefs(), {
      recording_available: { enabled: false },
    });

    expect(prefs.recording_available).toEqual({ enabled: false, email_enabled: false });
    expect(prefs.request_status.enabled).toBe(true);
    expect(prefs.request_submitted.enabled).toBe(true);
  });

  it("treats only an explicit false as disabled", () => {
    const prefs = mergeNotificationPrefs(defaultNotificationPrefs(), {
      request_status: { enabled: "yes" },
      request_submitted: { enabled: 0 },
    });

    expect(prefs.request_status.enabled).toBe(true);
    expect(prefs.request_submitted.enabled).toBe(true);
  });

  it("preserves email_enabled booleans and ignores junk values", () => {
    const prefs = mergeNotificationPrefs(defaultNotificationPrefs(), {
      request_submitted: { email_enabled: true },
      recording_available: "not-an-object",
    });

    expect(prefs.request_submitted.email_enabled).toBe(true);
    expect(prefs.recording_available).toEqual({ enabled: true, email_enabled: false });
  });

  it("ignores unknown types so a future event cannot shadow a real one", () => {
    const prefs = mergeNotificationPrefs(defaultNotificationPrefs(), {
      recording_deleted: { enabled: false },
    });

    expect(Object.keys(prefs).sort()).toEqual([...NOTIFICATION_TYPES].sort());
  });
});
