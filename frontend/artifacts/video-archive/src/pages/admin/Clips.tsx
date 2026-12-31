import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "wouter";
import { useAuth } from "@/contexts/AuthContext";
import { resolveApiPath } from "@/lib/api-base";
import { Card, CardContent } from "@/components/ui/card";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatRelativeTime } from "@/lib/formatters";
import { formatTimecode } from "@/lib/timecode";
import { formatClipViews } from "@/lib/clips";
import { proxyUrl } from "@/lib/proxy-url";
import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  ArrowSquareOut,
  CheckCircle,
  Clock,
  EyeSlash,
  FilmStrip,
  Shield,
  WarningCircle,
  XCircle,
} from "@phosphor-icons/react";

interface AdminRecording {
  id: string;
  username?: string | null;
  room_title?: string | null;
  thumbnail_url?: string | null;
  duration?: number | null;
  timestamp?: string | null;
}

interface AdminClip {
  id: string;
  performer_key: string;
  performer_username: string;
  recording_id?: string | null;
  owner_id?: string | null;
  kind: string;
  source?: string | null;
  start_sec: number;
  duration_sec: number;
  status: string;
  clip_url?: string | null;
  thumb_url?: string | null;
  view_count?: number | null;
  error?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  deleted_at?: string | null;
  recording?: AdminRecording | null;
  report_count?: number;
  pending_report_count?: number;
}

interface AdminClipReport {
  id: string;
  clip_id: string;
  reporter_id?: string | null;
  reason: string;
  details?: string | null;
  status: string;
  admin_notes?: string | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  created_at: string;
  updated_at?: string | null;
  clip?: AdminClip | null;
}

type TopTab = "reports" | "clips";
type ReportFilter = "pending" | "reviewing" | "resolved" | "dismissed" | "all";
type ReportAction = "reviewing" | "resolved" | "dismissed";

const REPORT_TABS: { id: ReportFilter; label: string }[] = [
  { id: "pending", label: "Pending" },
  { id: "reviewing", label: "Reviewing" },
  { id: "resolved", label: "Resolved" },
  { id: "dismissed", label: "Dismissed" },
  { id: "all", label: "All" },
];

const KIND_LABELS: Record<string, string> = {
  auto_highlight: "Spotlight",
  auto_moment: "Auto moment",
  user_clip: "User clip",
  showreel: "Showreel",
};

const REASON_LABELS: Record<string, string> = {
  privacy: "Privacy",
  consent: "Consent",
  minors: "Minor safety",
  copyright: "Copyright",
  impersonation: "Impersonation",
  harassment: "Harassment",
  spam: "Spam",
  other: "Other",
};

function reportStatusVariant(status: string): BadgeProps["variant"] {
  switch (status) {
    case "pending":
      return "pending";
    case "reviewing":
      return "moderator";
    case "resolved":
      return "approved";
    case "dismissed":
      return "rejected";
    default:
      return "secondary";
  }
}

function clipStatusVariant(status: string): BadgeProps["variant"] {
  switch (status) {
    case "ready":
      return "approved";
    case "queued":
      return "pending";
    case "processing":
      return "moderator";
    case "failed":
      return "rejected";
    default:
      return "secondary";
  }
}

function clipThumb(clip: AdminClip): string | null {
  return proxyUrl(clip.thumb_url) ?? proxyUrl(clip.recording?.thumbnail_url ?? null);
}

function recordingHref(clip: AdminClip): string | null {
  if (!clip.recording_id) return null;
  return `/video/${encodeURIComponent(clip.recording_id)}${
    clip.start_sec > 0 ? `?t=${Math.floor(clip.start_sec)}` : ""
  }`;
}

async function adminJson<T>(
  path: string,
  headers: Record<string, string>,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(resolveApiPath(path), {
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...headers,
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body?.error === "string" && body.error.trim()) {
        message = body.error.trim();
      }
    } catch {
      // Non-JSON error body — keep the HTTP status.
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

interface ReportCardProps {
  report: AdminClipReport;
  busy: boolean;
  onUpdateStatus: (report: AdminClipReport, status: ReportAction, notes: string) => void;
  onModerateClip: (clipId: string, action: "hide" | "restore", note?: string) => void;
}

function ReportCard({ report, busy, onUpdateStatus, onModerateClip }: ReportCardProps) {
  const [note, setNote] = useState(report.admin_notes ?? "");
  const clip = report.clip ?? null;
  const hidden = !!clip?.deleted_at;
  const poster = clip ? clipThumb(clip) : null;
  const sourceHref = clip ? recordingHref(clip) : null;

  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant={reportStatusVariant(report.status)}>{report.status}</Badge>
            <Badge variant="destructive">
              {REASON_LABELS[report.reason] ?? report.reason}
            </Badge>
            <span className="text-xs text-muted-foreground">
              {formatRelativeTime(report.created_at)}
            </span>
            <span className="text-[11px] text-muted-foreground/60 font-mono">
              report {report.id.slice(0, 8)}
            </span>
            {report.reporter_id && (
              <span className="text-[11px] text-muted-foreground/60">
                by {report.reporter_id.slice(0, 8)}
              </span>
            )}
          </div>
          {hidden && <Badge variant="destructive">Clip hidden</Badge>}
        </div>

        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative w-full sm:w-44 aspect-video rounded-md overflow-hidden bg-black shrink-0 ring-1 ring-white/10">
            {poster ? (
              <img
                src={poster}
                alt=""
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                className="absolute inset-0 w-full h-full object-cover"
              />
            ) : (
              <span className="absolute inset-0 flex items-center justify-center bg-secondary">
                <FilmStrip size={22} weight="duotone" className="text-muted-foreground/30" />
              </span>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-1.5">
            {clip ? (
              <>
                <div className="flex items-center gap-2 flex-wrap">
                  <Link
                    href={`/performers/${encodeURIComponent(clip.performer_username)}`}
                    className="text-sm font-semibold text-foreground hover:text-primary transition-colors"
                  >
                    {clip.performer_username}
                  </Link>
                  <Badge variant="secondary">{KIND_LABELS[clip.kind] ?? clip.kind}</Badge>
                  <Badge variant={clipStatusVariant(clip.status)}>{clip.status}</Badge>
                  {(clip.report_count ?? 0) > 0 && (
                    <span className="text-[11px] text-muted-foreground">
                      {clip.report_count} total report{clip.report_count === 1 ? "" : "s"}
                    </span>
                  )}
                </div>
                <p className="text-xs text-muted-foreground truncate">
                  {clip.recording?.room_title || "Untitled recording"}
                </p>
                <p className="text-[11px] text-muted-foreground/70 tabular-nums">
                  {formatTimecode(clip.start_sec)} →{" "}
                  {formatTimecode(clip.start_sec + clip.duration_sec)} ·{" "}
                  {formatClipViews(clip.view_count ?? 0)} views · clip{" "}
                  <span className="font-mono">{clip.id.slice(0, 8)}</span>
                </p>
                <div className="flex items-center gap-2 flex-wrap pt-1">
                  {sourceHref && (
                    <Link
                      href={sourceHref}
                      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-border/60 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors"
                    >
                      <ArrowSquareOut size={11} />
                      Source recording
                    </Link>
                  )}
                  {clip.clip_url && (
                    <a
                      href={clip.clip_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-border/60 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors"
                    >
                      <ArrowSquareOut size={11} />
                      Open clip
                    </a>
                  )}
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                The reported clip is no longer available.
              </p>
            )}
          </div>
        </div>

        {report.details && (
          <div className="rounded-md border border-border/50 bg-secondary/30 px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">
              Reporter details
            </p>
            <p className="text-xs text-foreground whitespace-pre-wrap break-words">
              {report.details}
            </p>
          </div>
        )}

        {report.admin_notes && report.status !== "pending" && (
          <p className="text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground/80">Previous note:</span>{" "}
            {report.admin_notes}
          </p>
        )}

        <div className="space-y-2">
          <label className="block">
            <span className="sr-only">Reviewer note</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              maxLength={1000}
              placeholder="Reviewer note (optional)"
              className="w-full rounded-md border border-border/60 bg-secondary/30 px-2.5 py-1.5 text-xs text-foreground outline-none transition-colors focus:border-primary/60 focus:ring-1 focus:ring-primary/20 resize-y"
            />
          </label>
          <div className="flex items-center justify-end gap-2 flex-wrap">
            {report.status !== "reviewing" && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onUpdateStatus(report, "reviewing", note)}
              >
                <Clock size={12} />
                Start review
              </Button>
            )}
            {report.status !== "resolved" && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onUpdateStatus(report, "resolved", note)}
              >
                <CheckCircle size={12} />
                Resolve
              </Button>
            )}
            {report.status !== "dismissed" && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onUpdateStatus(report, "dismissed", note)}
              >
                <XCircle size={12} />
                Dismiss
              </Button>
            )}
            {clip && !hidden && (
              <Button
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => onModerateClip(clip.id, "hide", note)}
              >
                <EyeSlash size={12} />
                Hide clip
              </Button>
            )}
            {clip && hidden && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onModerateClip(clip.id, "restore")}
              >
                <ArrowCounterClockwise size={12} />
                Restore clip
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export default function AdminClips() {
  const { session } = useAuth();
  const [tab, setTab] = useState<TopTab>("reports");

  const [reportStatus, setReportStatus] = useState<ReportFilter>("pending");
  const [reports, setReports] = useState<AdminClipReport[]>([]);
  const [reportsLoading, setReportsLoading] = useState(false);
  const [reportsError, setReportsError] = useState<string | null>(null);

  const [clips, setClips] = useState<AdminClip[]>([]);
  const [clipsTotal, setClipsTotal] = useState(0);
  const [clipsLoading, setClipsLoading] = useState(false);
  const [clipsError, setClipsError] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [hiddenFilter, setHiddenFilter] = useState("all");
  const [searchInput, setSearchInput] = useState("");
  const [appliedQ, setAppliedQ] = useState("");

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
    return headers;
  }, [session]);

  const loadReports = useCallback(async () => {
    if (!session?.access_token) return;
    setReportsLoading(true);
    setReportsError(null);
    try {
      const data = await adminJson<{ reports?: AdminClipReport[] }>(
        `/api/admin/clip-reports?status=${encodeURIComponent(reportStatus)}`,
        authHeaders(),
      );
      setReports(Array.isArray(data.reports) ? data.reports : []);
    } catch (err) {
      setReportsError(err instanceof Error ? err.message : "Failed to load clip reports");
    } finally {
      setReportsLoading(false);
    }
  }, [session, reportStatus, authHeaders]);

  const loadClips = useCallback(async () => {
    if (!session?.access_token) return;
    setClipsLoading(true);
    setClipsError(null);
    try {
      const params = new URLSearchParams();
      if (kindFilter !== "all") params.set("kind", kindFilter);
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (hiddenFilter !== "all") params.set("hidden", hiddenFilter);
      if (appliedQ.trim()) params.set("q", appliedQ.trim());
      const qs = params.toString();
      const data = await adminJson<{ clips?: AdminClip[]; total?: number }>(
        `/api/admin/clips${qs ? `?${qs}` : ""}`,
        authHeaders(),
      );
      setClips(Array.isArray(data.clips) ? data.clips : []);
      setClipsTotal(typeof data.total === "number" ? data.total : (data.clips?.length ?? 0));
    } catch (err) {
      setClipsError(err instanceof Error ? err.message : "Failed to load clips");
    } finally {
      setClipsLoading(false);
    }
  }, [session, kindFilter, statusFilter, hiddenFilter, appliedQ, authHeaders]);

  useEffect(() => {
    if (tab === "reports") void loadReports();
  }, [tab, loadReports]);

  useEffect(() => {
    if (tab === "clips") void loadClips();
  }, [tab, loadClips]);

  const refreshCurrent = () => {
    setActionError(null);
    if (tab === "reports") void loadReports();
    else void loadClips();
  };

  const updateReport = async (
    report: AdminClipReport,
    status: ReportAction,
    notes: string,
  ) => {
    setBusyKey(`report:${report.id}`);
    setActionError(null);
    try {
      await adminJson<{ report: AdminClipReport }>(
        `/api/admin/clip-reports/${encodeURIComponent(report.id)}`,
        authHeaders(),
        {
          method: "PATCH",
          body: JSON.stringify({ status, admin_notes: notes.trim() }),
        },
      );
      await loadReports();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to update clip report");
    } finally {
      setBusyKey(null);
    }
  };

  const moderateClip = async (
    clipId: string,
    action: "hide" | "restore",
    note?: string,
  ) => {
    if (
      action === "hide" &&
      typeof window !== "undefined" &&
      !window.confirm("Hide this clip from the public site and resolve its open reports?")
    ) {
      return;
    }
    setBusyKey(`clip:${clipId}`);
    setActionError(null);
    try {
      await adminJson<{ ok: boolean }>(
        `/api/admin/clips/${encodeURIComponent(clipId)}`,
        authHeaders(),
        {
          method: "PATCH",
          body: JSON.stringify({ action, note: note?.trim() || undefined }),
        },
      );
      if (tab === "reports") await loadReports();
      else await loadClips();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to moderate clip");
    } finally {
      setBusyKey(null);
    }
  };

  const applySearch = (event: FormEvent) => {
    event.preventDefault();
    setAppliedQ(searchInput.trim());
  };

  const loadingCurrent = tab === "reports" ? reportsLoading : clipsLoading;

  return (
    <div className="p-6">
      <div className="flex items-start justify-between gap-4 flex-wrap mb-6">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground mb-2">
            <Shield size={15} weight="duotone" className="text-primary" />
            <span>Admin</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">Clips</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Review viewer reports, hide harmful clips, and inspect automatic and user-generated
            clips.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={refreshCurrent} disabled={loadingCurrent}>
          <ArrowsClockwise size={14} className={loadingCurrent ? "animate-spin" : ""} />
          Refresh
        </Button>
      </div>

      <div className="flex items-center justify-between gap-3 flex-wrap mb-5">
        <Tabs value={tab} onValueChange={(v) => setTab(v as TopTab)}>
          <TabsList>
            <TabsTrigger value="reports">Reports</TabsTrigger>
            <TabsTrigger value="clips">All clips</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {actionError && (
        <div
          role="alert"
          className="flex items-center gap-2 p-3 bg-destructive/10 border border-destructive/30 rounded-md text-xs text-destructive mb-4"
        >
          <WarningCircle size={15} weight="duotone" className="shrink-0" />
          {actionError}
        </div>
      )}

      {tab === "reports" ? (
        <>
          <Tabs
            value={reportStatus}
            onValueChange={(v) => setReportStatus(v as ReportFilter)}
            className="mb-4"
          >
            <TabsList>
              {REPORT_TABS.map((item) => (
                <TabsTrigger key={item.id} value={item.id}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {reportsError && (
            <div className="p-4 bg-destructive/10 border border-destructive/30 rounded-md text-sm text-destructive mb-4">
              {reportsError}
            </div>
          )}

          {reportsLoading && reports.length === 0 ? (
            <div className="space-y-3">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-44 bg-muted/30 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : reports.length === 0 ? (
            <div className="py-16 text-center border border-border/40 rounded-lg">
              <Shield size={30} weight="duotone" className="mx-auto text-muted-foreground/40 mb-3" />
              <p className="text-sm text-muted-foreground">
                No {reportStatus === "all" ? "" : reportStatus} clip reports found.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {reports.map((report) => (
                <ReportCard
                  key={`${report.id}:${report.updated_at ?? ""}:${report.status}`}
                  report={report}
                  busy={busyKey !== null}
                  onUpdateStatus={(item, status, notes) => void updateReport(item, status, notes)}
                  onModerateClip={(clipId, action, note) =>
                    void moderateClip(clipId, action, note)
                  }
                />
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <form onSubmit={applySearch} className="flex flex-wrap items-center gap-2 mb-4">
            <input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search performer or clip UUID"
              aria-label="Search clips"
              className="h-9 min-w-[220px] flex-1 sm:flex-none sm:w-64 rounded-md border border-border/60 bg-secondary/40 px-3 text-xs text-foreground outline-none transition-colors focus:border-primary/60 focus:ring-1 focus:ring-primary/20"
            />
            <Button type="submit" variant="outline" size="sm">
              Search
            </Button>
            {appliedQ && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearchInput("");
                  setAppliedQ("");
                }}
              >
                Clear search
              </Button>
            )}
            <select
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value)}
              aria-label="Filter by clip kind"
              className="h-9 rounded-md border border-border/60 bg-secondary/40 px-2.5 text-xs text-foreground outline-none focus:border-primary/60"
            >
              <option value="all">All kinds</option>
              <option value="auto_highlight">Spotlight</option>
              <option value="auto_moment">Auto moment</option>
              <option value="user_clip">User clip</option>
              <option value="showreel">Showreel</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by clip status"
              className="h-9 rounded-md border border-border/60 bg-secondary/40 px-2.5 text-xs text-foreground outline-none focus:border-primary/60"
            >
              <option value="all">All statuses</option>
              <option value="queued">Queued</option>
              <option value="processing">Processing</option>
              <option value="ready">Ready</option>
              <option value="failed">Failed</option>
            </select>
            <select
              value={hiddenFilter}
              onChange={(e) => setHiddenFilter(e.target.value)}
              aria-label="Filter by visibility"
              className="h-9 rounded-md border border-border/60 bg-secondary/40 px-2.5 text-xs text-foreground outline-none focus:border-primary/60"
            >
              <option value="all">All visibility</option>
              <option value="visible">Visible</option>
              <option value="only">Hidden only</option>
            </select>
          </form>

          {clipsError && (
            <div className="p-4 bg-destructive/10 border border-destructive/30 rounded-md text-sm text-destructive mb-4">
              {clipsError}
            </div>
          )}

          {clipsLoading && clips.length === 0 ? (
            <div className="space-y-2">
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="h-28 bg-muted/30 rounded-lg animate-pulse" />
              ))}
            </div>
          ) : clips.length === 0 ? (
            <div className="py-16 text-center border border-border/40 rounded-lg">
              <FilmStrip size={30} weight="duotone" className="mx-auto text-muted-foreground/40 mb-3" />
              <p className="text-sm text-muted-foreground">No clips match these filters.</p>
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground mb-3">
                {clipsTotal} clip{clipsTotal === 1 ? "" : "s"} match
                {clipsLoading ? " · refreshing…" : ""}
              </p>
              <div className="space-y-2">
                {clips.map((clip) => {
                  const hidden = !!clip.deleted_at;
                  const poster = clipThumb(clip);
                  const sourceHref = recordingHref(clip);
                  const busy = busyKey === `clip:${clip.id}`;
                  return (
                    <div
                      key={clip.id}
                      className="flex flex-col sm:flex-row gap-3 p-3 border border-border/50 rounded-lg bg-card"
                    >
                      <div className="relative w-full sm:w-40 aspect-video rounded-md overflow-hidden bg-black shrink-0 ring-1 ring-white/10">
                        {poster ? (
                          <img
                            src={poster}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            referrerPolicy="no-referrer"
                            className="absolute inset-0 w-full h-full object-cover"
                          />
                        ) : (
                          <span className="absolute inset-0 flex items-center justify-center bg-secondary">
                            <FilmStrip size={22} weight="duotone" className="text-muted-foreground/30" />
                          </span>
                        )}
                        {hidden && (
                          <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/75 border border-rose-400/40 text-[10px] font-semibold text-rose-300">
                            Hidden
                          </span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1 flex flex-col gap-1.5">
                        <div className="flex items-start justify-between gap-3 flex-wrap">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <Link
                                href={`/performers/${encodeURIComponent(clip.performer_username)}`}
                                className="text-sm font-semibold text-foreground hover:text-primary transition-colors truncate"
                              >
                                {clip.performer_username}
                              </Link>
                              <Badge variant="secondary">
                                {KIND_LABELS[clip.kind] ?? clip.kind}
                              </Badge>
                              <Badge variant={clipStatusVariant(clip.status)}>
                                {clip.status}
                              </Badge>
                              {(clip.report_count ?? 0) > 0 && (
                                <Badge variant="destructive">
                                  {clip.pending_report_count ?? 0} open / {clip.report_count} reports
                                </Badge>
                              )}
                            </div>
                            <p className="text-[11px] text-muted-foreground truncate mt-1">
                              {clip.recording?.room_title || "Untitled recording"}
                            </p>
                            <p className="text-[11px] text-muted-foreground/70 mt-0.5 tabular-nums">
                              {formatTimecode(clip.start_sec)} →{" "}
                              {formatTimecode(clip.start_sec + clip.duration_sec)} ·{" "}
                              {formatClipViews(clip.view_count ?? 0)} views ·{" "}
                              {clip.owner_id ? `owner ${clip.owner_id.slice(0, 8)}` : "system"} ·{" "}
                              {clip.created_at ? formatRelativeTime(clip.created_at) : ""}
                            </p>
                            {clip.error && (
                              <p className="text-[11px] text-destructive/90 break-words mt-1">
                                {clip.error}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                            {sourceHref && (
                              <Link
                                href={sourceHref}
                                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-border/60 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors"
                              >
                                <ArrowSquareOut size={11} />
                                Source
                              </Link>
                            )}
                            {clip.clip_url && (
                              <a
                                href={clip.clip_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-border/60 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors"
                              >
                                <ArrowSquareOut size={11} />
                                Open clip
                              </a>
                            )}
                            {hidden ? (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                onClick={() => void moderateClip(clip.id, "restore")}
                              >
                                <ArrowCounterClockwise size={12} />
                                Restore
                              </Button>
                            ) : (
                              <Button
                                variant="destructive"
                                size="sm"
                                disabled={busy}
                                onClick={() => void moderateClip(clip.id, "hide")}
                              >
                                <EyeSlash size={12} />
                                Hide
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
