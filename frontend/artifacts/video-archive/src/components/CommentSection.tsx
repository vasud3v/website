import { useState, useCallback, useMemo, memo } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListComments,
  useCreateComment,
  useCreateReply,
  useToggleCommentLike,
  getListCommentsQueryKey,
} from "@workspace/api-client-react";
import type { Comment, ListCommentsSort } from "@workspace/api-client-react";
import { getSessionId } from "@/lib/session";
import { formatRelativeTime } from "@/lib/formatters";
import { trackActivity } from "@/lib/rum";
import { useAuth } from "@/contexts/AuthContext";
import {
  extractTimecodeSegments,
  extractTimestampedMoments,
  formatTimecode,
  type CommentMomentNode,
} from "@/lib/timecode";
import {
  ChatCircleDots,
  ThumbsUp,
  ArrowBendUpLeft,
  CaretDown,
  CaretUp,
  CircleNotch,
  PaperPlaneRight,
  SignIn,
  Play,
  Clock,
} from "@phosphor-icons/react";
import { Skeleton } from "@/components/ui/skeleton";

const SORT_OPTIONS: { value: ListCommentsSort; label: string }[] = [
  { value: "new", label: "Newest" },
  { value: "top", label: "Top" },
  { value: "old", label: "Oldest" },
];

interface CommentFormProps {
  placeholder?: string;
  onSubmit: (author: string, content: string) => Promise<void>;
  compact?: boolean;
  onCancel?: () => void;
}

const CommentForm = memo(function CommentForm({ placeholder = "Write a comment…", onSubmit, compact = false, onCancel }: CommentFormProps) {
  const [author, setAuthor] = useState("");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (!content.trim() || loading) return;
    setLoading(true);
    setError(null);
    try {
      await onSubmit(author.trim() || "Anonymous", content.trim());
      setContent("");
      if (compact) setAuthor("");
    } catch {
      // Previously this rejected into the void: the spinner stopped, the text
      // looked sent, and the comment was actually lost.
      setError("Couldn't post that. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [content, author, onSubmit, compact, loading]);

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
      {!compact && (
        <input
          type="text"
          placeholder="Your name (optional)"
          value={author}
          onChange={(e) => setAuthor(e.target.value)}
          maxLength={100}
          className="w-full h-8 bg-secondary border border-border/50 focus:border-primary/50 rounded-lg px-3 text-xs outline-none transition-all placeholder:text-muted-foreground/40"
        />
      )}
      <div className="flex gap-2">
        <textarea
          placeholder={placeholder}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          maxLength={5000}
          rows={compact ? 2 : 3}
          className="flex-1 bg-secondary border border-border/50 focus:border-primary/50 rounded-lg px-3 py-2 text-xs outline-none transition-all placeholder:text-muted-foreground/40 resize-none"
        />
      </div>
      {error && (
        <p role="alert" className="text-[11px] text-destructive/80">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={loading || !content.trim()}
          className="inline-flex items-center gap-1.5 h-7 px-3 border border-primary/30 text-primary text-xs font-medium rounded-lg hover:border-primary/60 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {loading ? <CircleNotch size={12} weight="bold" className="animate-spin" /> : <PaperPlaneRight size={12} weight="bold" />}
          {compact ? "Reply" : "Post"}
        </button>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="h-7 px-3 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
});

interface CommentNodeProps {
  comment: Comment;
  depth?: number;
  recordingId: string;
  sessionId: string;
  userLoggedIn: boolean;
  onLike: (id: number, liked: boolean) => void;
  onReplyPosted: () => void;
  onSeek?: (sec: number) => void;
  durationSec?: number | null;
}

function CommentContent({
  content,
  durationSec,
  onSeek,
}: {
  content: string;
  durationSec?: number | null;
  onSeek?: (sec: number) => void;
}) {
  const segments = useMemo(
    () => extractTimecodeSegments(content, { durationSec }),
    [content, durationSec],
  );
  if (!onSeek || !segments.some((segment) => segment.type === "timecode")) {
    return <>{content}</>;
  }
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.type !== "timecode") {
          return <span key={`text-${index}`}>{segment.text}</span>;
        }
        const label = formatTimecode(segment.seconds);
        return (
          <button
            key={`tc-${index}-${segment.seconds}`}
            type="button"
            onClick={() => onSeek(segment.seconds)}
            aria-label={`Jump to ${label}`}
            title={`Jump to ${label}`}
            className="inline-flex items-center gap-0.5 mx-0.5 -my-0.5 px-1.5 py-0.5 rounded-md border border-primary/25 bg-primary/10 font-mono tabular-nums text-[11px] leading-none text-primary hover:bg-primary/20 hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 align-baseline transition-colors cursor-pointer"
          >
            <Play size={9} weight="fill" aria-hidden="true" />
            {segment.text}
          </button>
        );
      })}
    </>
  );
}

const CommentNode = memo(function CommentNode({ comment, depth = 0, recordingId, sessionId, userLoggedIn, onLike, onReplyPosted, onSeek, durationSec }: CommentNodeProps) {
  const [showReply, setShowReply] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [localLikes, setLocalLikes] = useState(comment.likes ?? 0);
  const [localLiked, setLocalLiked] = useState(comment.user_liked ?? false);

  const createReply = useCreateReply();

  const handleLike = useCallback(() => {
    const newLiked = !localLiked;
    setLocalLiked(newLiked);
    setLocalLikes((n: number) => n + (newLiked ? 1 : -1));
    onLike(comment.id, newLiked);
  }, [localLiked, onLike, comment.id]);

  const handleReplySubmit = useCallback(async (author: string, content: string) => {
    await createReply.mutateAsync({
      commentId: comment.id,
      data: { author, content, session_id: sessionId },
    });
    // Analytics: reply posted.
    trackActivity("comment_reply", { meta: { comment_id: String(comment.id), recording_id: recordingId } });
    setShowReply(false);
    onReplyPosted();
  }, [createReply, comment.id, recordingId, sessionId, onReplyPosted]);

  const hasReplies = (comment.replies?.length ?? 0) > 0;
  const initials = (comment.author || "A").slice(0, 2).toUpperCase();

  return (
    <div className={`${depth > 0 ? "ml-4 pl-4 border-l border-border/30" : ""}`}>
      <div className="py-3 group">
        <div className="flex items-start gap-2.5">
          <div className="w-6 h-6 rounded-full bg-primary/10 flex items-center justify-center shrink-0 mt-0.5 text-[9px] font-bold text-primary/70 uppercase">
            {initials}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs font-semibold text-foreground/80 truncate max-w-[200px]">{comment.author}</span>
              <span className="text-[10px] text-muted-foreground/40 tabular-nums">
                {formatRelativeTime(comment.created_at)}
              </span>
            </div>
            <p className={`text-xs leading-relaxed break-words [overflow-wrap:anywhere] ${comment.deleted ? "text-muted-foreground/40 italic" : "text-foreground/70"}`}>
              {comment.deleted ? (
                comment.content
              ) : (
                <CommentContent content={comment.content} durationSec={durationSec} onSeek={onSeek} />
              )}
            </p>
            {!comment.deleted && (
              <div className="flex items-center gap-3 mt-2">
                <button
                  onClick={userLoggedIn ? handleLike : undefined}
                  className={`flex items-center gap-1 text-[10px] transition-colors ${localLiked ? "text-primary" : userLoggedIn ? "text-muted-foreground/50 hover:text-foreground/60" : "text-muted-foreground/30 cursor-default"}`}
                >
                  <ThumbsUp size={12} weight={localLiked ? "fill" : "regular"} />
                  {localLikes > 0 && <span>{localLikes}</span>}
                </button>
                {depth === 0 && (
                  <button
                    onClick={userLoggedIn ? () => setShowReply((v) => !v) : undefined}
                    className={`flex items-center gap-1 text-[10px] transition-colors ${userLoggedIn ? "text-muted-foreground/50 hover:text-foreground/60" : "text-muted-foreground/30 cursor-default"}`}
                  >
                    <ArrowBendUpLeft size={12} weight="bold" />
                    Reply
                  </button>
                )}
                {hasReplies && (
                  <button
                    onClick={() => setCollapsed((v) => !v)}
                    className="flex items-center gap-1 text-[10px] text-muted-foreground/40 hover:text-muted-foreground/60 transition-colors"
                  >
                    {collapsed ? <CaretDown size={11} weight="bold" /> : <CaretUp size={11} weight="bold" />}
                    {collapsed
                      ? `${comment.replies?.length} repl${comment.replies?.length === 1 ? "y" : "ies"}`
                      : "hide"}
                  </button>
                )}
              </div>
            )}
            {showReply && (
              <div className="mt-3">
                <CommentForm
                  placeholder={`Reply to ${comment.author}…`}
                  onSubmit={handleReplySubmit}
                  compact
                  onCancel={() => setShowReply(false)}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {!collapsed && hasReplies && (
        <div>
          {comment.replies!.map((reply: Comment) => (
            <CommentNode
              key={reply.id}
              comment={reply}
              depth={depth + 1}
              recordingId={recordingId}
              sessionId={sessionId}
              userLoggedIn={userLoggedIn}
              onLike={onLike}
              onReplyPosted={onReplyPosted}
              onSeek={onSeek}
              durationSec={durationSec}
            />
          ))}
        </div>
      )}
    </div>
  );
});

interface CommentSectionProps {
  recordingId: string;
  durationSec?: number | null;
  onSeek?: (sec: number) => void;
}

export function CommentSection({ recordingId, durationSec = null, onSeek }: CommentSectionProps) {
  const { user } = useAuth();
  const sessionId = getSessionId();
  const [sort, setSort] = useState<ListCommentsSort>("new");
  const queryClient = useQueryClient();

  const { data: comments, isLoading, isError, refetch } = useListComments(
    { recording_id: recordingId, sort, session_id: sessionId },
    { query: { enabled: !!recordingId, queryKey: getListCommentsQueryKey({ recording_id: recordingId, sort, session_id: sessionId }) } },
  );

  const createComment = useCreateComment();
  const toggleCommentLike = useToggleCommentLike();

  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({
      queryKey: getListCommentsQueryKey({ recording_id: recordingId, sort, session_id: sessionId }),
    });
  }, [queryClient, recordingId, sort, sessionId]);

  const handleLike = useCallback((commentId: number, _liked: boolean) => {
    toggleCommentLike.mutate({
      commentId,
      data: { session_id: sessionId },
    });
    // Analytics: comment like toggle.
    trackActivity("comment_like", { meta: { comment_id: String(commentId), recording_id: recordingId } });
  }, [toggleCommentLike, sessionId, recordingId]);

  const handlePost = useCallback(async (author: string, content: string) => {
    await createComment.mutateAsync({
      data: { recording_id: recordingId, author, content, session_id: sessionId },
    });
    // Analytics: comment posted.
    trackActivity("comment", { meta: { recording_id: recordingId } });
    invalidate();
  }, [createComment, recordingId, sessionId, invalidate]);

  const count = comments?.reduce((n: number, c: Comment) => n + 1 + (c.replies?.length ?? 0), 0) ?? 0;
  const moments = useMemo(() => {
    if (!comments?.length) return [];
    return extractTimestampedMoments(comments as CommentMomentNode[], {
      durationSec,
      limit: 6,
      mergeSeconds: 5,
    });
  }, [comments, durationSec]);

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <ChatCircleDots size={16} weight="duotone" className="text-primary/70" />
          Comments
          {count > 0 && (
            <span className="text-xs text-muted-foreground/50 font-normal">{count}</span>
          )}
        </h3>
        <div className="flex items-center gap-1">
          {SORT_OPTIONS.map((o) => (
            <button
              key={o.value}
              onClick={() => setSort(o.value)}
              aria-pressed={sort === o.value}
              className={`px-2.5 py-1 text-[10px] rounded-lg transition-colors ${
                sort === o.value
                  ? "text-primary border border-primary/30 font-medium"
                  : "text-muted-foreground/50 hover:text-foreground/60"
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      {user ? (
        <CommentForm
          onSubmit={handlePost}
          placeholder="Write a comment… include a time like 1:23 to jump there"
        />
      ) : (
        <div className="flex items-center gap-2 p-4 border border-border/40 rounded-xl bg-secondary">
          <SignIn size={16} weight="bold" className="text-muted-foreground/50" />
          <p className="text-xs text-muted-foreground/60">
            <Link href="/login" className="text-primary hover:underline font-medium">Sign in</Link> to leave a comment
          </p>
        </div>
      )}

      {onSeek && moments.length > 0 && (
        <div className="rounded-xl border border-primary/20 bg-primary/[0.04] p-3">
          <div className="flex items-center gap-1.5 mb-2 text-[11px] font-medium text-muted-foreground/70">
            <Clock size={12} weight="bold" className="text-primary/70" />
            Moments from comments
          </div>
          <div className="flex flex-wrap gap-1.5">
            {moments.map((moment) => (
              <button
                key={`${moment.commentId}-${moment.seconds}`}
                type="button"
                onClick={() => onSeek(moment.seconds)}
                title={`${moment.author}: ${moment.excerpt}`}
                aria-label={`Jump to moment at ${moment.label} from ${moment.author}`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/50 bg-secondary/70 px-2 py-1 text-[11px] text-foreground/80 hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 transition-colors cursor-pointer"
              >
                <Play size={10} weight="fill" className="text-primary" aria-hidden="true" />
                <span className="font-mono tabular-nums text-primary">{moment.label}</span>
                <span className="max-w-[140px] truncate text-muted-foreground/60">@{moment.author}</span>
                {moment.likes > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground/50">
                    <ThumbsUp size={9} weight="fill" aria-hidden="true" />
                    {moment.likes}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-0 divide-y divide-border/20">
        {isLoading ? (
          Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="py-3 flex gap-2.5">
              <Skeleton className="w-6 h-6 rounded-full shrink-0" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            </div>
          ))
        ) : isError ? (
          <div className="py-8 text-center">
            <p className="text-xs text-muted-foreground/60">Couldn&apos;t load comments.</p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="mt-2 text-xs font-medium text-primary hover:underline cursor-pointer"
            >
              Try again
            </button>
          </div>
        ) : comments && comments.length > 0 ? (
          comments.map((comment: Comment) => (
            <CommentNode
              key={comment.id}
              comment={comment}
              recordingId={recordingId}
              sessionId={sessionId}
              userLoggedIn={!!user}
              onLike={handleLike}
              onReplyPosted={invalidate}
              onSeek={onSeek}
              durationSec={durationSec}
            />
          ))
        ) : (
          <p className="py-8 text-xs text-muted-foreground/40 text-center">
            No comments yet. Be the first!
          </p>
        )}
      </div>
    </div>
  );
}
