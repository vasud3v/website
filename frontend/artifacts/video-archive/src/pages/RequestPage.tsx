import { useState, useEffect, useRef } from "react";
import { useLocation, Link } from "wouter";
import { motion } from "framer-motion";
import Stepper, { Step } from "@/components/Stepper";
import { PerformerDetailsCard, PerformerLookupLoading, PerformerLookupNotFound, PerformerLookupError } from "@/components/PerformerDetailsCard";
import { usePerformerLookup, useCreateRequest, useDeleteRequest, useMyRequests, type PerformerLookupResult } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useMarkRequestNotificationsRead } from "@/hooks/use-request-notifications";
import { Layout } from "@/components/Layout";
import { AdBanner } from "@/components/ads/AdBanner";
import { toast } from "@/hooks/use-toast";
import { FilmStrip, Sparkle, CheckCircle, CircleNotch, ArrowLeft, Trash, XCircle } from "@phosphor-icons/react";
import { formatRelativeTime } from "@/lib/formatters";
import {
  STATUS_LABEL_DETAIL,
  getLookupOutcome,
  getStatusConfig,
  type StatusKey,
} from "@/lib/request-constants";
import { ConfirmSubmitRow } from "@/components/ConfirmSubmitRow";

type Platform = "chaturbate" | "stripchat" | null;

export default function RequestPage() {
  const { user } = useAuth();
  const [location, setLocation] = useLocation();
  // Parse the query string into a plain id (slicing from the first "?" keeps
  // this correct when the path has no search at all).
  const viewId = new URLSearchParams(
    location.includes("?") ? location.slice(location.indexOf("?") + 1) : "",
  ).get("id");
  const [step, setStep] = useState(1);
  const [platform, setPlatform] = useState<Platform>(null);
  const [username, setUsername] = useState("");
  const [debouncedUsername, setDebouncedUsername] = useState("");
  const [notes, setNotes] = useState("");
  const [priority, setPriority] = useState<"low" | "normal" | "high">("normal");
  const [submitted, setSubmitted] = useState(false);
  const [submissionId, setSubmissionId] = useState<string | null>(null);
  const [alreadyTrackedNotice, setAlreadyTrackedNotice] = useState<string | null>(null);
  // The performer check is advisory: when the platform can't be reached (or
  // answers "not found" for a room that exists), the user can still submit
  // for manual review. Without this an unreachable cb.xxx blocked every
  // Chaturbate request with a hard "Performer not found".
  const [allowUnverified, setAllowUnverified] = useState(false);
  // Bumped when a submission fails so the <Stepper> remounts at the current
  // step — otherwise it stays past its last step and renders nothing, leaving
  // the user on a blank page after an error.
  const [stepperKey, setStepperKey] = useState(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // ── Fetch user's requests (for ?id= view) ─────────────────────────
  // Shares the ["my-requests"] query with MyRequests/Profile instead of
  // duplicating the fetch (and its error handling) inline.
  const {
    data: myRequests = [],
    isLoading: loadingRequests,
    isError: requestsError,
  } = useMyRequests({ enabled: !!viewId && !!user });

  const viewedRequest = viewId ? myRequests.find((r) => String(r.id) === viewId) : null;

  // Landing here from a notification link must clear that notification's
  // unread state (the bell linked here but nothing ever marked it read).
  useMarkRequestNotificationsRead(viewId, !!user);

  const {
    data: lookupData,
    isFetching: lookupLoading,
    isError: lookupError,
    error: lookupErrorObj,
    refetch: refetchLookup,
  } = usePerformerLookup(platform ?? "", debouncedUsername);

  const createRequest = useCreateRequest();
  const deleteRequest = useDeleteRequest();

  useEffect(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    if (username.trim().length >= 2) {
      debounceTimer.current = setTimeout(() => {
        setDebouncedUsername(username.trim().toLowerCase());
      }, 600);
    } else {
      setDebouncedUsername("");
    }
    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, [username]);

  const handlePlatformSelect = (p: Platform) => {
    setPlatform(p);
    setStep(2);
  };

  const handleRetry = () => {
    setUsername("");
    setDebouncedUsername("");
    setStep(2);
  };

  // The lookup result must be for the username currently in the box. While the
  // 600ms debounce is pending (or right after an edit) `debouncedUsername` lags
  // behind the input, so stale results for the previous username must not be
  // treated as verification for the new one.
  const normalizedUsername = username.trim().toLowerCase();
  const lookupInSync = normalizedUsername.length >= 2 && normalizedUsername === debouncedUsername;
  // While a fresh username is still debouncing, the previous result must not be
  // shown or treated as verification for the new one.
  const lookupPending = normalizedUsername.length >= 2 && !lookupInSync;
  const lookedUpData = lookupInSync ? lookupData ?? null : null;
  const lookupOutcome = getLookupOutcome(lookedUpData, lookupLoading || lookupPending);
  const lookupBlocked =
    lookupOutcome === "loading" ||
    lookupOutcome === "in_archive" ||
    (lookupOutcome === "not_found" && !allowUnverified);

  const handleSubmit = async () => {
    if (createRequest.isPending) return;
    // The step indicators let a user jump straight to the submit step, so the
    // prerequisites have to be re-checked here rather than trusted from flow.
    if (!platform || !normalizedUsername || lookupBlocked) {
      toast({
        title: "Finish the performer check first",
        description: "Pick a platform and wait for the performer lookup to finish before submitting.",
        variant: "destructive",
      });
      setStep(platform ? 2 : 1);
      setStepperKey((k) => k + 1);
      return;
    }

    try {
      const result = await createRequest.mutateAsync({
        platform,
        performer_username: normalizedUsername,
        notes: notes.trim() || undefined,
        priority,
      });

      // A 200 with no id means nothing was written (this used to happen when
      // the deployed worker answered POST /api/requests with its GET stub).
      // Never show a success screen for a request that does not exist.
      if (!result?.id) {
        throw new Error(
          JSON.stringify({ error: "The server did not confirm the request. Please try again." }),
        );
      }

      setSubmissionId(result.id);
      setAlreadyTrackedNotice(result.already_tracked ? result.message ?? null : null);
      setSubmitted(true);
      toast({
        title: result.already_tracked ? "Already Monitored!" : "Success",
        description: result.message || "Request submitted successfully!",
      });
    } catch (err) {
      let message = "Failed to submit request. Please try again.";
      if (err instanceof Error) {
        try {
          const body = JSON.parse(err.message);
          if (body.error) message = body.error;
        } catch {
          // err.message is plain text
        }
      }
      toast({ title: "Error", description: message, variant: "destructive" });
      // Put the form back on its last step so the user can fix and retry.
      setStepperKey((k) => k + 1);
    }
  };

  useEffect(() => {
    if (step === 1) {
      setDebouncedUsername("");
      setUsername("");
      setAllowUnverified(false);
    }
  }, [step]);

  if (!user) {
    return (
      <Layout>
        <div className="min-h-[60vh] flex items-center justify-center">
          <p className="text-muted-foreground">Please sign in to submit a request.</p>
        </div>
      </Layout>
    );
  }

  // â”€â”€ Request detail view (navigated from notification) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (viewId) {
    if (loadingRequests) {
      return (
        <Layout>
          <div className="min-h-[60vh] flex items-center justify-center">
            <CircleNotch size={24} className="text-primary/60 animate-spin" />
          </div>
        </Layout>
      );
    }

    if (viewedRequest) {
      const statusCfg = getStatusConfig(viewedRequest.status);
      const StatusIcon = statusCfg.icon;
      const performerName = viewedRequest.performer_username ?? "a performer";

      return (
        <Layout>
          <div className="min-h-[60vh] flex items-center justify-center px-4 py-12">
            <div className="w-full max-w-md">
              <Link
                href="/request"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors mb-6"
              >
                <ArrowLeft size={14} />
                Back to new request
              </Link>

              <div className="rounded-lg border border-border/30 bg-card overflow-hidden">
                <div className="p-5 space-y-4">
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center ${statusCfg.bg}`}>
                      <StatusIcon className={`w-5 h-5 ${statusCfg.color}`} />
                    </div>
                    <div>
                      <p className="text-[11px] text-muted-foreground uppercase tracking-wide font-medium">Request Status</p>
                      <p className={`text-base font-bold ${statusCfg.color}`}>{STATUS_LABEL_DETAIL[viewedRequest.status as StatusKey] ?? statusCfg.label}</p>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <p className="text-[11px] text-muted-foreground uppercase tracking-wide">Platform</p>
                      <p className="text-foreground font-medium capitalize">{viewedRequest.platform}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-muted-foreground uppercase tracking-wide">Performer</p>
                      <p className="text-foreground font-medium">@{performerName}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-muted-foreground uppercase tracking-wide">Priority</p>
                      <p className="text-foreground font-medium capitalize">{viewedRequest.priority}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-muted-foreground uppercase tracking-wide">Submitted</p>
                      <p className="text-foreground font-medium">{formatRelativeTime(viewedRequest.created_at)}</p>
                    </div>
                  </div>

                  {viewedRequest.notes && (
                    <div>
                      <p className="text-[11px] text-muted-foreground uppercase tracking-wide mb-1">Notes</p>
                      <p className="text-xs text-muted-foreground/80 bg-secondary/50 rounded-lg px-3 py-2">{viewedRequest.notes}</p>
                    </div>
                  )}
                </div>
              </div>

              <div className="mt-6 flex justify-center gap-3">
                {viewedRequest.status !== "done" && (
                  <button
                    onClick={async () => {
                      if (!confirm(`Delete request for @${viewedRequest.performer_username ?? "this performer"}?`)) return;
                      try {
                        await deleteRequest.mutateAsync(viewedRequest.id);
                        toast({ title: "Deleted", description: "Request has been deleted." });
                        setLocation("/my-requests");
                      } catch {
                        toast({ title: "Error", description: "Failed to delete request.", variant: "destructive" });
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs border border-destructive/30 text-destructive hover:border-destructive/60 rounded-lg transition-colors"
                  >
                    <Trash size={12} />
                    Delete request
                  </button>
                )}
                <Link
                  href="/request"
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs border border-primary/30 text-primary hover:border-primary/60 rounded-lg transition-colors"
                >
                  Submit a new request
                </Link>
              </div>
            </div>
          </div>
        </Layout>
      );
    }

    // The request list failed to load — don't pretend the request is missing.
    if (requestsError) {
      return (
        <Layout>
          <div className="min-h-[60vh] flex items-center justify-center px-4">
            <div className="text-center max-w-sm">
              <XCircle size={44} weight="duotone" className="text-destructive/40 mx-auto mb-4" />
              <h2 className="text-lg font-bold text-foreground mb-1">Couldn't load this request</h2>
              <p className="text-xs text-muted-foreground mb-6">
                Something went wrong while loading your requests. Please try again.
              </p>
              <Link
                href="/my-requests"
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              >
                <ArrowLeft size={12} />
                Back to my requests
              </Link>
            </div>
          </div>
        </Layout>
      );
    }

    // Request ID specified but not found
    return (
      <Layout>
        <div className="min-h-[60vh] flex items-center justify-center px-4">
          <div className="text-center max-w-sm">
            <XCircle size={44} weight="duotone" className="text-muted-foreground/30 mx-auto mb-4" />
            <h2 className="text-lg font-bold text-foreground mb-1">Request not found</h2>
            <p className="text-xs text-muted-foreground mb-6">This request could not be found or may have been deleted.</p>
            <Link
              href="/request"
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              <ArrowLeft size={12} />
              Back to requests
            </Link>
          </div>
        </div>
      </Layout>
    );
  }

  if (submitted) {
    return (
      <Layout>
        <div className="min-h-[60vh] flex items-center justify-center px-4">
          <div className="w-full max-w-md text-center">
            <motion.div
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ type: "spring", duration: 0.6 }}
            >
              <CheckCircle size={56} weight="duotone" className="text-green-500 mx-auto mb-6" />
            </motion.div>
            <h2 className="text-xl font-bold text-foreground mb-2">
              {alreadyTrackedNotice ? "Already Monitored in DVR Fleet!" : "Request Submitted!"}
            </h2>
            {alreadyTrackedNotice ? (
              <div className="bg-primary/10 border border-primary/20 text-foreground text-xs p-3 rounded-lg mb-3 text-left">
                <p className="font-semibold text-primary mb-1">Fleet Status: Actively Monitored</p>
                <p className="text-muted-foreground leading-relaxed">{alreadyTrackedNotice}</p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground mb-6">
                Your request for{" "}
                <span className="font-semibold text-foreground">@{username}</span> on{" "}
                <span className="font-semibold text-foreground capitalize">{platform}</span> has been submitted.
              </p>
            )}
            {submissionId && (
              <p className="text-xs text-muted-foreground/50 mb-8">
                Request ID: {submissionId}
              </p>
            )}
            <div className="flex gap-3 justify-center">
              <button
                onClick={() => setLocation("/")}
                className="px-4 py-2 text-xs border border-border/60 text-muted-foreground hover:text-foreground rounded-lg transition-colors"
              >
                Back to archive
              </button>
              <button
                onClick={() => {
                  setSubmitted(false);
                  setStep(1);
                  setPlatform(null);
                  setUsername("");
                  setDebouncedUsername("");
                  setNotes("");
                  setPriority("normal");
                  setSubmissionId(null);
                  setAlreadyTrackedNotice(null);
                }}
                className="px-4 py-2 text-xs border border-primary/30 text-primary hover:border-primary/60 rounded-lg transition-colors"
              >
                Submit another
              </button>
            </div>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="min-h-[60vh] flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-lg">
          <div className="text-center mb-8">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-primary/8 border border-primary/20 text-xs text-primary mb-4">
              <Sparkle size={13} weight="duotone" />
              Request a performer
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              Request Recording
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Request a performer from Chaturbate or Stripchat
            </p>
          </div>

          <Stepper
            key={stepperKey}
            initialStep={step}
            onStepChange={(s) => setStep(s)}
            onFinalStepCompleted={handleSubmit}
            backButtonText="Back"
            nextButtonText={step === 3 ? "Submit Request" : "Continue"}
            canNext={
              step === 1 ? !!platform :
              step === 2 ? !lookupBlocked :
              true
            }
          >
            <Step>
              <Step1PlatformSelect onSelect={handlePlatformSelect} />
            </Step>
            <Step>
              <Step2PerformerLookup
                platform={platform}
                username={username}
                onUsernameChange={(v) => {
                  setUsername(v);
                  // Any edit invalidates the manual-review confirmation.
                  setAllowUnverified(false);
                }}
                lookupData={lookedUpData}
                lookupLoading={lookupLoading || lookupPending}
                lookupError={lookupError}
                lookupErrorMessage={lookupErrorObj instanceof Error ? lookupErrorObj.message : "Lookup failed"}
                onRetry={handleRetry}
                allowUnverified={allowUnverified}
                onAllowUnverifiedChange={setAllowUnverified}
              />
            </Step>
            <Step>
              <Step3Confirm
                platform={platform}
                username={username}
                lookupData={lookedUpData}
                notes={notes}
                onNotesChange={setNotes}
                priority={priority}
                onPriorityChange={setPriority}
                isSubmitting={createRequest.isPending}
              />
            </Step>
          </Stepper>

          {/* Bottom ad â€” 300Ã—100 rectangle under the form */}
          <AdBanner file="rect-300x100" className="mt-8" />
        </div>
      </div>
    </Layout>
  );
}

function Step1PlatformSelect({ onSelect }: { onSelect: (p: Platform) => void }) {
  return (
    <div className="space-y-4 py-4">
      <p className="text-xs text-muted-foreground text-center">
        Select which platform the performer streams on
      </p>
      <div className="grid grid-cols-2 gap-4">
        <button
          onClick={() => onSelect("chaturbate")}
          className="group relative flex flex-col items-center gap-3 p-6 rounded-xl border border-border/40 bg-card hover:border-emerald-500/40 hover:bg-emerald-500/5 transition-all duration-200"
        >
          <div className="w-14 h-14 rounded-full bg-emerald-500/10 flex items-center justify-center group-hover:bg-emerald-500/20 transition-colors">
            <FilmStrip size={24} weight="duotone" className="text-emerald-400" />
          </div>
          <div className="text-center">
            <p className="text-sm font-bold text-foreground group-hover:text-emerald-400 transition-colors">
              Chaturbate
            </p>
            <p className="text-[10px] text-muted-foreground mt-0.5">
              Most popular cam site
            </p>
          </div>
        </button>
        <button
          onClick={() => onSelect("stripchat")}
          className="group relative flex flex-col items-center gap-3 p-6 rounded-xl border border-border/40 bg-card hover:border-violet-500/40 hover:bg-violet-500/5 transition-all duration-200"
        >
          <div className="w-14 h-14 rounded-full bg-violet-500/10 flex items-center justify-center group-hover:bg-violet-500/20 transition-colors">
            <Sparkle size={24} weight="duotone" className="text-violet-400" />
          </div>
          <div className="text-center">
            <p className="text-sm font-bold text-foreground group-hover:text-violet-400 transition-colors">
              Stripchat
            </p>
            <p className="text-[10px] text-muted-foreground mt-0.5">
              Newer, fast-growing platform
            </p>
          </div>
        </button>
      </div>
    </div>
  );
}

interface Step2PerformerLookupProps {
  platform: Platform;
  username: string;
  onUsernameChange: (v: string) => void;
  lookupData: PerformerLookupResult | null;
  lookupLoading: boolean;
  lookupError: boolean;
  lookupErrorMessage: string;
  onRetry: () => void;
  allowUnverified: boolean;
  onAllowUnverifiedChange: (v: boolean) => void;
}

function Step2PerformerLookup({
  platform,
  username,
  onUsernameChange,
  lookupData,
  lookupLoading,
  lookupError: hasError,
  lookupErrorMessage,
  onRetry,
  allowUnverified,
  onAllowUnverifiedChange,
}: Step2PerformerLookupProps) {
  const data = lookupData;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [username]);

  return (
    <div className="space-y-4 py-2">
      <div className="space-y-2">
        <label className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          Performer username on{" "}
          <span className="capitalize font-semibold text-foreground">{platform}</span>
        </label>
        <div className="relative">
          <input
            ref={inputRef}
            type="text"
            aria-label="Performer username"
            value={username}
            onChange={(e) => onUsernameChange(e.target.value)}
            placeholder="e.g. sexysusan"
            spellCheck={false}
            autoComplete="off"
            maxLength={100}
            className="w-full h-10 bg-secondary border border-border/60 focus:border-primary/50 rounded-lg px-3 text-sm outline-none transition-all placeholder:text-muted-foreground/40"
          />
          {username && (
            <p className="text-[10px] text-muted-foreground/50 mt-1">
              Profile: {platform === "chaturbate" ? "cb.xxx" : "stripchat.com"}/{username.toLowerCase()}
            </p>
          )}
        </div>
      </div>

      {username.trim().length >= 2 && (
        <div className="mt-4">
          {lookupLoading && (
            <PerformerLookupLoading platform={platform ?? ""} username={username} />
          )}
          {!lookupLoading && hasError && (
            <PerformerLookupError message={lookupErrorMessage} onRetry={onRetry} />
          )}
          {!lookupLoading && !hasError && data && (
            data.exists ? (
              <>
                <PerformerDetailsCard data={data} />
                {data.in_archive && data.archive_recording_count && data.archive_recording_count > 0 && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 mt-2">
                    <p className="text-xs font-medium text-amber-500">Already in archive</p>
                    <p className="text-[11px] text-muted-foreground mt-1">
                      @{username} already has {data.archive_recording_count} recording{data.archive_recording_count === 1 ? "" : "s"} in the archive. Click Back to try a different username.
                    </p>
                  </div>
                )}
              </>
            ) : data.platform_check_failed ? (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
                <p className="text-xs font-medium text-amber-500">Could not verify performer on {platform}</p>
                <p className="text-[11px] text-muted-foreground mt-1">
                  The platform check failed — you can still submit this request and it will be reviewed manually.
                </p>
              </div>
            ) : (
              <>
                <PerformerLookupNotFound
                  platform={platform ?? ""}
                  username={username}
                  onRetry={onRetry}
                />
                <div className="mt-2 space-y-1.5">
                  <ConfirmSubmitRow checked={allowUnverified} onChange={onAllowUnverifiedChange}>
                    I checked the profile — this performer exists. Submit the request for manual
                    review anyway.
                  </ConfirmSubmitRow>
                  <p className="text-[10px] text-muted-foreground/50 px-1">
                    The platform check can fail for private, geoblocked or hidden rooms.
                  </p>
                </div>
              </>
            )
          )}
        </div>
      )}

      {!username && (
        <div className="flex flex-col items-center justify-center py-8 text-center">
          <div className="w-10 h-10 rounded-full bg-secondary flex items-center justify-center mb-3">
            <FilmStrip size={18} weight="duotone" className="text-muted-foreground/40" />
          </div>
          <p className="text-xs text-muted-foreground">
            Type a username to check if the performer exists on {platform}
          </p>
        </div>
      )}
    </div>
  );
}

interface Step3ConfirmProps {
  platform: Platform;
  username: string;
  lookupData: PerformerLookupResult | null;
  notes: string;
  onNotesChange: (v: string) => void;
  priority: "low" | "normal" | "high";
  onPriorityChange: (v: "low" | "normal" | "high") => void;
  isSubmitting: boolean;
}

function Step3Confirm({
  platform,
  username,
  lookupData,
  notes,
  onNotesChange,
  priority,
  onPriorityChange,
  isSubmitting,
}: Step3ConfirmProps) {
  return (
    <div className="space-y-5 py-2">
      {lookupData && (
        <PerformerDetailsCard data={lookupData} />
      )}

      <div className="space-y-2">
        <label className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          Notes (optional)
        </label>
        <textarea
          aria-label="Request notes (optional)"
          value={notes}
          onChange={(e) => onNotesChange(e.target.value)}
          placeholder="Any specific details about this request..."
          rows={3}
          maxLength={1000}
          className="w-full bg-secondary border border-border/60 focus:border-primary/50 rounded-lg px-3 py-2 text-sm outline-none transition-all placeholder:text-muted-foreground/40 resize-none"
        />
      </div>

      <div className="space-y-2">
        <p id="request-priority-label" className="text-xs font-medium text-muted-foreground">
          Priority
        </p>
        <div role="group" aria-labelledby="request-priority-label" className="flex gap-2">
          {(["low", "normal", "high"] as const).map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={priority === p}
              onClick={() => onPriorityChange(p)}
              className={`flex-1 h-9 text-xs font-medium rounded-lg border transition-colors ${
                priority === p
                  ? "border-primary/50 bg-primary/8 text-primary"
                  : "border-border/60 text-muted-foreground hover:text-foreground hover:border-border"
              }`}
            >
              {p.charAt(0).toUpperCase() + p.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {isSubmitting && (
        <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground py-2">
          <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          Submitting...
        </div>
      )}
    </div>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
