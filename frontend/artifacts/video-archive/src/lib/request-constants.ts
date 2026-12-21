import type { ComponentType } from "react";
import { Clock, CheckCircle, XCircle, Checks } from "@phosphor-icons/react";

export type StatusKey = "pending" | "approved" | "rejected" | "done";

export interface StatusConfig {
  label: string;
  color: string;
  bg: string;
  /** Static border utility — Tailwind only emits classes written out in full,
   *  so this can never be built at runtime like `border-${color}/30`. */
  border: string;
  icon: ComponentType<{ className?: string; size?: number | string }>;
}

export const STATUS_CONFIG: Record<StatusKey, StatusConfig> = {
  pending: {
    label: "Pending",
    color: "text-amber-500",
    bg: "bg-amber-500/10",
    border: "border-amber-500/30",
    icon: Clock,
  },
  approved: {
    label: "Approved",
    color: "text-blue-500",
    bg: "bg-blue-500/10",
    border: "border-blue-500/30",
    icon: CheckCircle,
  },
  rejected: {
    label: "Rejected",
    color: "text-red-500",
    bg: "bg-red-500/10",
    border: "border-red-500/30",
    icon: XCircle,
  },
  done: {
    label: "Completed",
    color: "text-green-500",
    bg: "bg-green-500/10",
    border: "border-green-500/30",
    icon: Checks,
  },
};

/** Human-readable status label with a check/cross suffix for display in detail views. */
export const STATUS_LABEL_DETAIL: Record<StatusKey, string> = {
  pending: "Pending",
  approved: "Approved ✓",
  rejected: "Rejected ✗",
  done: "Completed ✓",
};

/** Return config for any status string, falling back to "pending". */
export function getStatusConfig(status: string): StatusConfig {
  return STATUS_CONFIG[status as StatusKey] ?? STATUS_CONFIG.pending;
}

// ─── Lookup gating ───────────────────────────────────────────────

export interface LookupGateData {
  exists?: boolean;
  platform_check_failed?: boolean;
  in_archive?: boolean;
  archive_recording_count?: number | null;
}

/**
 * True when a request must NOT move past the performer-lookup step.
 *
 * Previously the pages only disabled Continue for an explicit "in archive" or
 * "not found" result, which meant that while the lookup was still in flight
 * (or had errored) `lookupData` was undefined and Continue stayed ENABLED — so
 * a user could submit a request for a performer who was never verified.
 *
 * Rules:
 *  - still loading, or no result yet  → blocked
 *  - performer already in the archive → blocked (nothing to capture)
 *  - lookup says the performer exists  → allowed
 *  - the platform check failed        → allowed (queued for manual review)
 *  - a definitive "not found"         → blocked
 */
export type LookupOutcome =
  | "loading"
  | "in_archive"
  | "exists"
  | "check_failed"
  | "not_found";

/**
 * Classify a performer lookup for gating the request wizard.
 *
 * "check_failed" means the platform check itself was inconclusive (blocked,
 * challenged or timed out) — the performer may well exist, so this is treated
 * as acceptable with manual review. "not_found" is a definitive "no such
 * room" answer from the platform.
 */
export function getLookupOutcome(
  data: LookupGateData | null | undefined,
  isLoading: boolean,
): LookupOutcome {
  if (isLoading || !data) return "loading";
  if (data.in_archive && (data.archive_recording_count ?? 0) > 0) return "in_archive";
  if (data.exists) return "exists";
  if (data.platform_check_failed) return "check_failed";
  return "not_found";
}

/**
 * True when a request must NOT move past the performer-lookup step on its own.
 * Callers can still unblock "not_found" behind an explicit user confirmation
 * (see getLookupOutcome) so upstream flakiness can never trap a user.
 *
 * Rules:
 *  - still loading, or no result yet  → blocked
 *  - performer already in the archive → blocked (nothing to capture)
 *  - lookup says the performer exists  → allowed
 *  - the platform check failed        → allowed (queued for manual review)
 *  - a definitive "not found"         → blocked unless the user overrides
 */
export function isLookupBlocking(
  data: LookupGateData | null | undefined,
  isLoading: boolean,
): boolean {
  const outcome = getLookupOutcome(data, isLoading);
  return outcome === "loading" || outcome === "in_archive" || outcome === "not_found";
}
