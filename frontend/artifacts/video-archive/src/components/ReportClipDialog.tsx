import { useEffect, useState, type FormEvent } from "react";
import { Link } from "wouter";
import { CircleNotch, Shield, WarningCircle } from "@phosphor-icons/react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/contexts/AuthContext";
import { useLocation } from "wouter";
import { userApi, type ClipReportReason } from "@/lib/user-api";
import { toast } from "@/hooks/use-toast";

export interface ReportableClip {
  id: string;
  performer_username: string;
}

interface ReportClipDialogProps {
  clip: ReportableClip | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const REASONS: { value: ClipReportReason; label: string }[] = [
  { value: "privacy", label: "Privacy concern" },
  { value: "consent", label: "Consent / non-consensual content" },
  { value: "minors", label: "Involves a minor" },
  { value: "copyright", label: "Copyright infringement" },
  { value: "impersonation", label: "Impersonation" },
  { value: "harassment", label: "Harassment or abuse" },
  { value: "spam", label: "Spam or misleading" },
  { value: "other", label: "Other" },
];

const DETAILS_MAX = 2000;

/**
 * Report dialog for public clips. Signed-in viewers submit to
 * POST /api/clips/:id/report; signed-out viewers are offered sign-in or the
 * general content-removal form.
 */
export function ReportClipDialog({ clip, open, onOpenChange }: ReportClipDialogProps) {
  const { user } = useAuth();
  const [location] = useLocation();
  const [reason, setReason] = useState("");
  const [details, setDetails] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setReason("");
    setDetails("");
    setError(null);
    setSubmitting(false);
  }, [open, clip?.id]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!clip || submitting) return;
    if (!reason) {
      setError("Choose a reason for the report.");
      return;
    }
    const trimmedDetails = details.trim();
    if (reason === "other" && trimmedDetails.length < 10) {
      setError("Please describe the issue (at least 10 characters).");
      return;
    }
    if (trimmedDetails.length > DETAILS_MAX) {
      setError(`Details cannot exceed ${DETAILS_MAX} characters.`);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await userApi.reportClip(clip.id, {
        reason: reason as ClipReportReason,
        details: trimmedDetails || undefined,
      });
      onOpenChange(false);
      toast({
        title: "Report submitted",
        description: "A moderator will review this clip.",
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not submit report. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const loginHref = `/login?redirect=${encodeURIComponent(location || "/")}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <WarningCircle size={17} weight="duotone" className="text-amber-400" />
            Report clip
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {clip
              ? `Report this clip from ${clip.performer_username} for moderator review.`
              : "Report this clip for moderator review."}
          </DialogDescription>
        </DialogHeader>

        {!user ? (
          <div className="space-y-4 pt-2">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Sign in to submit a clip report so moderators can follow up and prevent duplicate
              reports. For urgent privacy or legal requests you can also use the{" "}
              <Link href="/content-removal" className="text-primary hover:underline">
                content removal form
              </Link>{" "}
              without signing in.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="h-9 px-3.5 rounded-lg border border-border/60 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <Link
                href={loginHref}
                onClick={() => onOpenChange(false)}
                className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors"
              >
                <Shield size={13} weight="bold" />
                Sign in to report
              </Link>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4 pt-2">
            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-foreground">Reason</span>
              <select
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  setError(null);
                }}
                className="w-full h-9 rounded-lg border border-border/60 bg-secondary/40 px-3 text-sm text-foreground outline-none transition-colors focus:border-primary/60 focus:ring-2 focus:ring-primary/10"
              >
                <option value="" disabled>
                  Choose a reason
                </option>
                {REASONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-foreground">
                Details{" "}
                <span className="font-normal text-muted-foreground">
                  {reason === "other" ? "(required)" : "(optional)"}
                </span>
              </span>
              <textarea
                value={details}
                onChange={(e) => {
                  setDetails(e.target.value);
                  setError(null);
                }}
                rows={4}
                maxLength={DETAILS_MAX}
                placeholder="Anything that helps a moderator assess this clip."
                className="w-full rounded-lg border border-border/60 bg-secondary/40 px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-primary/60 focus:ring-2 focus:ring-primary/10 resize-y"
              />
              <span className="block text-right text-[10px] text-muted-foreground tabular-nums">
                {details.length}/{DETAILS_MAX}
              </span>
            </label>

            {error && (
              <p
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                disabled={submitting}
                className="h-9 px-3.5 rounded-lg border border-border/60 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <CircleNotch size={13} weight="bold" className="animate-spin" />
                    Submitting…
                  </>
                ) : (
                  "Submit report"
                )}
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
