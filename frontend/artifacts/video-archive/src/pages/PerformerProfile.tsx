import { Fragment, useState, useMemo, useEffect, useRef, useCallback } from "react";
import { useParams, Link, useLocation, useSearch } from "wouter";
import { getSavedPaginationProgress, savePaginationProgress, getSavedFeedUrl, handleSmartBack } from "@/lib/pagination-progress";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTrackedMutation } from "@/contexts/SyncStatusContext";
import { useGetPerformer, getGetPerformerQueryKey } from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { VideoCard } from "@/components/VideoCard";
import { PerformerSpotlight, type PerformerHighlightRow } from "@/components/PerformerSpotlight";
import { PerformerClipsGallery } from "@/components/PerformerClipsGallery";
import { usePerformerClips } from "@/lib/clips";
import { PlatformBadge } from "@/components/PlatformBadge";
import { AdGridCard } from "@/components/ads/AdGridCard";
import { isAdCard } from "@/lib/ad-creatives";
import { Skeleton } from "@/components/ui/skeleton";
import { OptimizedImage } from "@/components/ui/optimized-image";
import { useAuth } from "@/contexts/AuthContext";
import { userApi, type PerformerFollow } from "@/lib/user-api";
import { trackActivity } from "@/lib/rum";
import { useRecentlyWatched } from "@/hooks/use-recently-watched";
import { usePreloadRecordings } from "@/hooks/use-preload-recordings";
import {
  WarningCircle,
  ArrowLeft,
  Heart,
  SignIn,
  UsersThree,
  FilmStrip,
} from "@phosphor-icons/react";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import { toast } from "@/hooks/use-toast";
import { proxyUrl } from "@/lib/proxy-url";
import {
  absoluteUrl,
  canonicalUrl,
  organizationNode,
  SITE_URL,
  truncate,
  usePageSeo,
  websiteNode,
} from "@/lib/seo";

export default function PerformerProfile() {
  const { username } = useParams<{ username: string }>();
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const gridRef = useRef<HTMLDivElement>(null);

  const recentlyWatched = useRecentlyWatched();
  // Fetch watch stats for this performer
  const { data: watchStats } = useQuery({
    queryKey: ["user", "history", "stats"],
    queryFn: () => userApi.getWatchStats(),
    enabled: !!user,
    staleTime: 60_000,
  });
  const performerStats = watchStats?.topPerformers?.find(p => p.username.toLowerCase() === (username || "").toLowerCase());

  const { data: profileResponse, isLoading, isError, refetch: retryProfile } = useGetPerformer(username || "", {
    query: {
      enabled: !!username,
      queryKey: getGetPerformerQueryKey(username || ""),
    },
  });

  // Fetch the performer's single best 15s highlight clip (optional; falls
  // back seamlessly to the sprite/WebP/thumbnail spotlight if unavailable).
  const { data: performerHighlight } = useQuery<PerformerHighlightRow | null>({
    queryKey: ["performer", "highlight", (username || "").toLowerCase()],
    enabled: !!username,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const sbUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
      const sbKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
      if (!sbUrl || !sbKey || !username) return null;
      const key = encodeURIComponent(username.toLowerCase());
      const res = await fetch(
        `${sbUrl.replace(/\/$/, "")}/rest/v1/performer_highlights?performer_key=eq.${key}&limit=1`,
        { headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` } },
      );
      if (!res.ok) return null;
      const rows = (await res.json()) as PerformerHighlightRow[];
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    },
  });

  // Multi-clip gallery: ready auto moments / spotlight / user clips.
  const { data: performerClips = [] } = usePerformerClips(username);

  // The Worker API returns { performer: {...}, recordings, totalRecordings,
  // similar_performers } while the generated client types are flat. Unwrap the
  // nested performer object (and keep flat payloads working) so the page title,
  // avatar, gender and header show real data instead of "undefined".
  const profile = useMemo(() => {
    const raw = profileResponse as unknown as Record<string, unknown> | undefined;
    if (!raw) return undefined;
    const nested =
      raw.performer && typeof raw.performer === "object"
        ? (raw.performer as Record<string, unknown>)
        : null;
    if (!nested) return profileResponse;
    const recs = Array.isArray(raw.recordings)
      ? raw.recordings
      : Array.isArray(nested.recordings)
        ? (nested.recordings as unknown[])
        : [];
    return {
      ...nested,
      username: (nested.username as string) ?? raw.username ?? username ?? "",
      recording_count:
        (nested.recording_count as number | undefined) ??
        (raw.totalRecordings as number | undefined) ??
        recs.length,
      recordings: raw.recordings ?? recs,
      similar_performers: raw.similar_performers ?? nested.similar_performers ?? [],
    } as unknown as NonNullable<typeof profileResponse>;
  }, [profileResponse, username]);

  const { data: follows = [] } = useQuery({
    queryKey: ["user", "follows"],
    queryFn: () => userApi.getFollows(),
    enabled: !!user,
  });

  const isFollowing = follows.some(
    (f: PerformerFollow) => (f.performer_username ?? "").toLowerCase() === (username ?? "").toLowerCase(),
  );

  const searchString = useSearch();
  const queryParams = new URLSearchParams(searchString);
  const feedKey = `performer_${username}`;
  const savedPerformerPage = getSavedPaginationProgress(feedKey);
  const parsedUrlPage = Number.parseInt(queryParams.get("page") || "", 10);
  const initialPage = queryParams.has("page")
    ? (Number.isFinite(parsedUrlPage) && parsedUrlPage >= 1 ? parsedUrlPage : 1)
    : (Number.isFinite(savedPerformerPage) && savedPerformerPage > 1 ? savedPerformerPage : 1);

  // Paginate recordings client-side from the full list
  const [page, setPage] = useState(initialPage);
  const PAGE_SIZE = 40;
  const allRecordings = profile?.recordings ?? [];
  const similarPerformers = profile?.similar_performers ?? [];
  const totalPages = Math.ceil(allRecordings.length / PAGE_SIZE);
  // Clamp so navigating between performers (or the list shrinking) never
  // leaves us on a page beyond the last valid one (blank grid / "Page 3 of 2").
  const safePage = Math.min(page, Math.max(totalPages, 1));
  const pagedRecordings = useMemo(
    () => allRecordings.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [allRecordings, safePage],
  );

  useEffect(() => {
    savePaginationProgress(feedKey, safePage);
  }, [feedKey, safePage]);

  useEffect(() => {
    const params = new URLSearchParams(searchString);
    const p = Number.parseInt(params.get("page") || "1", 10);
    if (Number.isFinite(p) && p > 0 && p !== page) {
      setPage(p);
    }
  }, [searchString]);

  const handlePageChange = (newPage: number) => {
    setPage(newPage);
    savePaginationProgress(feedKey, newPage);
    const params = new URLSearchParams(searchString);
    if (newPage > 1) params.set("page", String(newPage));
    else params.delete("page");
    const qs = params.toString();
    setLocation(`/performers/${encodeURIComponent(username || "")}${qs ? "?" + qs : ""}`, { replace: true });
    gridRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const backPerformersHref = useMemo(() => getSavedFeedUrl("performers", "/performers"), []);
  const handleBackPerformers = useCallback((e?: React.MouseEvent) => {
    if (e && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
    if (e) e.preventDefault();
    handleSmartBack("/performers", "performers", setLocation);
  }, [setLocation]);

  // Reset pagination only when navigating to a DIFFERENT performer (not on
  // initial mount, so deep-linked ?page=N and saved pagination survive reload).
  const prevUsernameRef = useRef(username);
  useEffect(() => {
    if (prevUsernameRef.current !== username) {
      prevUsernameRef.current = username;
      setPage(1);
      savePaginationProgress(feedKey, 1);
    }
  }, [username, feedKey]);

  // Warm the media of ALL loaded recordings (capped at MAX_WARM_ITEMS
  // inside the hook), not just the visible client-side page — pages 2+ of
  // this performer are a slice of data we already have in memory, so their
  // thumbnails/sprites should be just as instant as page 1's.
  usePreloadRecordings(allRecordings);

  const follow = useTrackedMutation({
    mutationFn: () => userApi.addFollow(username!),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["user", "follows"] }),
    onError: (err: Error) => {
      toast({ title: "Failed to follow", description: err.message, variant: "destructive" });
    },
  });

  const unfollow = useTrackedMutation({
    mutationFn: () => userApi.removeFollow(username!),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["user", "follows"] }),
    onError: (err: Error) => {
      toast({ title: "Failed to unfollow", description: err.message, variant: "destructive" });
    },
  });

  const handleToggleFollow = () => {
    if (!user) {
      toast({ title: "Login required", description: "Sign in to follow performers" });
      setLocation("/login");
      return;
    }
    if (isFollowing) {
      unfollow.mutate();
    } else {
      follow.mutate();
    }
    // Analytics: performer follow/unfollow.
    trackActivity("follow", { meta: { username, action: isFollowing ? "unfollow" : "follow" } });
  };

  const latestThumbnail = profile?.recordings?.reduce<string | null>((found, rec) => {
    if (found) return found;
    return proxyUrl(rec.thumbnail_url || rec.preview_url || null);
  }, null) ?? null;

  // Tracked performers can have a profile (and avatar) before their first
  // recording exists — fall back to the catalogue avatar so the header isn't
  // just initials.
  const profileAvatar = latestThumbnail ?? proxyUrl(profile?.avatar_url ?? null);

  // Public, indexable performer profile metadata (overrides the generic
  // RouteSeoMeta fallback once the profile request resolves).
  const seoConfig = useMemo(() => {
    if (!profile) return null;

    const username = profile.username;
    const count = profile.recording_count ?? profile.recordings?.length ?? 0;
    const canonical = canonicalUrl(`/performers/${encodeURIComponent(username)}`);
    const image = absoluteUrl(profileAvatar);
    const genderLabel = profile.gender
      ? `${profile.gender.charAt(0).toUpperCase()}${profile.gender.slice(1)} `
      : "";
    const title = truncate(
      count > 0
        ? `${username} — ${count.toLocaleString()} Adult Cam Recordings`
        : `${username} — Adult Performer Profile`,
      68,
    );
    const description = truncate(
      count > 0
        ? `Explore ${count.toLocaleString()} archived adult cam recording${
            count === 1 ? "" : "s"
          } by ${username} on VAULT. Browse the public ${genderLabel}performer profile and watch their latest listings. Adults only (18+).`
        : `Explore ${username}'s public adult performer profile on VAULT and browse their archived cam recordings. Adults only (18+).`,
      300,
    );

    const recordings = (profile.recordings ?? []).slice(0, 20);

    return {
      title,
      description,
      canonical,
      image,
      imageAlt: `${username} adult performer profile on VAULT`,
      type: "profile" as const,
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          websiteNode(),
          organizationNode(),
          {
            "@type": "ProfilePage",
            "@id": `${canonical}#profile`,
            url: canonical,
            name: `${title} | VAULT`,
            description,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_URL}/#website` },
            mainEntity: {
              "@type": "Person",
              "@id": `${canonical}#person`,
              name: username,
              url: canonical,
              image: image ?? undefined,
              description: `Adult performer with ${count.toLocaleString()} archived recording${
                count === 1 ? "" : "s"
              } on VAULT.`,
            },
          },
          ...(recordings.length > 0
            ? [
                {
                  "@type": "ItemList",
                  name: `${username} recordings`,
                  numberOfItems: count,
                  itemListElement: recordings.map((rec, index) => ({
                    "@type": "ListItem",
                    position: index + 1,
                    url: `${SITE_URL}/video/${encodeURIComponent(rec.id)}`,
                    name: rec.room_title || rec.filename || username,
                  })),
                },
              ]
            : []),
        ],
      },
    };
  }, [profile, profileAvatar]);

  usePageSeo(seoConfig);

  if (isError || (!isLoading && !profile)) {
    return (
      <Layout>
        <div className="container mx-auto px-4 sm:px-6 py-20 text-center animate-fade-in-up">
          <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
            <WarningCircle size={28} weight="duotone" className="text-muted-foreground/40" />
          </div>
          <h1 className="text-xl font-bold mb-2">{isError ? "Couldn’t load performer" : "Performer not found"}</h1>
          <p className="text-sm text-muted-foreground mb-6">
            {isError ? "There may be a temporary connection issue or no records for this performer." : "No records for this performer."}
          </p>
          <div className="flex items-center justify-center gap-3 flex-wrap">
            {isError && (
              <button
                type="button"
                onClick={() => void retryProfile()}
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium text-primary border border-primary/30 hover:border-primary/60 rounded-lg transition-colors cursor-pointer"
              >
                Try again
              </button>
            )}
            <a
              href={backPerformersHref}
              onClick={handleBackPerformers}
              className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium text-primary hover:text-primary/80 border border-primary/20 hover:border-primary/40 rounded-lg transition-colors cursor-pointer"
            >
              <ArrowLeft size={13} weight="bold" />
              Back to directory
            </a>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="relative border-b border-border/50 overflow-hidden bg-gradient-to-b from-secondary/40 to-transparent">
        {/* Background image with parallax-style overlay */}
        {profileAvatar && (
          <>
            <div
              className="absolute inset-0 bg-cover bg-center opacity-[0.06] scale-105"
              style={{ backgroundImage: `url("${profileAvatar}")` }}
            />
            <div className="absolute inset-0 bg-gradient-to-t from-background via-background/60 to-transparent" />
          </>
        )}
        <div className="relative container mx-auto px-4 sm:px-6 py-10 sm:py-12">
          <a
            href={backPerformersHref}
            onClick={handleBackPerformers}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors mb-4 cursor-pointer"
          >
            <ArrowLeft size={12} weight="bold" /> Performers
          </a>

          <div className="flex flex-col lg:flex-row lg:items-start gap-8">
            {/* Left: Recu.me-style rotating preview / sprite spotlight */}
            {isLoading ? (
              <Skeleton className="w-full max-w-[460px] aspect-video rounded-xl shrink-0" />
            ) : allRecordings.length > 0 || performerHighlight ? (
              <PerformerSpotlight
                recordings={allRecordings}
                username={profile?.username ?? username ?? ""}
                highlight={performerHighlight}
                clips={performerClips}
              />
            ) : (
              <div className="w-24 h-24 rounded-full overflow-hidden shrink-0 ring-2 ring-border/60 bg-secondary shadow-lg">
                {profileAvatar ? (
                  <OptimizedImage
                    src={profileAvatar}
                    alt={profile?.username ?? ""}
                    width="avatar"
                    className="w-full h-full object-cover object-top"
                    containerClassName="w-full h-full"
                    fallback={
                      <div className="w-full h-full flex items-center justify-center bg-secondary">
                        <span className="text-xl font-black text-muted-foreground/30 uppercase">
                          {username?.slice(0, 2)}
                        </span>
                      </div>
                    }
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center bg-secondary">
                    <span className="text-xl font-black text-muted-foreground/30 uppercase">
                      {username?.slice(0, 2)}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Right: Stats strip, metadata & follow CTA */}
            <div className="flex-1 min-w-0 space-y-5">
              {isLoading ? (
                <div className="space-y-3">
                  <Skeleton className="h-8 w-48" />
                  <Skeleton className="h-4 w-64" />
                  <Skeleton className="h-9 w-28" />
                </div>
              ) : profile ? (
                <>
                  {/* Top KPI row */}
                  <div className="flex flex-wrap items-baseline gap-x-7 gap-y-2">
                    <div>
                      <div className="text-2xl font-bold tabular-nums text-foreground">
                        {(profile.recording_count != null ? profile.recording_count : profile.recordings?.length ?? 0).toLocaleString()}
                      </div>
                      <div className="text-[11px] text-muted-foreground">Recordings</div>
                    </div>
                    {allRecordings.filter((r) => Boolean(r.preview_url || r.sprite_url)).length > 0 && (
                      <div>
                        <div className="text-2xl font-bold tabular-nums text-foreground">
                          {allRecordings.filter((r) => Boolean(r.preview_url || r.sprite_url)).length.toLocaleString()}
                        </div>
                        <div className="text-[11px] text-muted-foreground">Previews</div>
                      </div>
                    )}
                    {performerStats && performerStats.count > 0 && (
                      <div>
                        <div className="text-2xl font-bold tabular-nums text-primary">
                          {performerStats.count.toLocaleString()}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          Watched{performerStats.watchMs > 0 ? ` (${Math.round(performerStats.watchMs / 60000)}m)` : ""}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Performer name & metadata rows */}
                  <div className="space-y-1.5 text-xs text-muted-foreground">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-muted-foreground/60">Name:</span>
                      <h1 className="text-base sm:text-lg font-bold tracking-tight text-foreground">{profile.username}</h1>
                      <PlatformBadge username={profile.username} variant="simple" className="text-xs text-muted-foreground/75" />
                    </div>
                    {profile.gender && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-muted-foreground/60">Gender:</span>
                        <span className="text-foreground/90 capitalize">{profile.gender}</span>
                      </div>
                    )}
                    {allRecordings[0]?.timestamp && !Number.isNaN(new Date(allRecordings[0].timestamp).getTime()) && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-muted-foreground/60">Last Broadcast:</span>
                        <span className="text-foreground/90 tabular-nums">
                          {new Date(allRecordings[0].timestamp).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Follow CTA */}
                  <button
                    onClick={handleToggleFollow}
                    disabled={follow.isPending || unfollow.isPending}
                    className={`inline-flex items-center gap-1.5 h-9 px-5 text-xs font-semibold rounded-lg border transition-all duration-200 disabled:opacity-60 cursor-pointer ${
                      user && isFollowing
                        ? "border-primary/60 text-primary hover:border-destructive/40 hover:text-destructive active:scale-95"
                        : "bg-primary text-primary-foreground border-primary hover:bg-primary/90 active:scale-95"
                    }`}
                  >
                    <Heart size={15} weight={user && isFollowing ? "fill" : "regular"} className="transition-all" />
                    {!user ? (
                      <><SignIn size={13} weight="bold" /> Sign in to Follow</>
                    ) : isFollowing ? (
                      "Following"
                    ) : (
                      "Follow"
                    )}
                  </button>
                </>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <div className="container mx-auto px-4 sm:px-6 py-10">
        {performerClips.length > 0 && (
          <PerformerClipsGallery
            clips={performerClips}
            username={profile?.username ?? username ?? ""}
            className="mb-8"
          />
        )}

        {/* Top ad — 728×90 / 468×60 / 300×100 */}
        <AdLeaderboard className="mb-8" />

        {isLoading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-8 animate-pulse">
            {[...Array(10)].map((_, i) => (
              <div key={i} className="space-y-2.5">
                <div className="w-full aspect-video rounded-lg bg-secondary/60" />
                <div className="h-3 w-3/4 rounded bg-secondary/40" />
                <div className="h-3 w-1/2 rounded bg-secondary/30" />
              </div>
            ))}
          </div>
        ) : pagedRecordings.length > 0 ? (
          <>
            <div ref={gridRef} className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-8">
              {pagedRecordings.map((rec, i) => (
                <Fragment key={rec.id}>
                  <div className="animate-fade-in-up" style={{ animationDelay: `${i * 30}ms` }}>
                    <VideoCard recording={rec} fetchPriority={i < 4 ? "high" : undefined} isWatched={recentlyWatched.has(rec.id)} showAdd />
                  </div>
                  {isAdCard(pagedRecordings, i) && <AdGridCard />}
                </Fragment>
              ))}
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-center gap-2 mt-10">
                <button
                  onClick={() => handlePageChange(Math.max(1, safePage - 1))}
                  disabled={safePage <= 1}
                  className="h-8 px-3 text-xs font-medium border border-border/50 text-muted-foreground hover:border-border hover:text-foreground rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  ← Prev
                </button>
                <span className="text-xs text-muted-foreground/60 tabular-nums">
                  Page {safePage} of {totalPages}
                </span>
                <button
                  onClick={() => handlePageChange(Math.min(totalPages, safePage + 1))}
                  disabled={safePage >= totalPages}
                  className="h-8 px-3 text-xs font-medium border border-border/50 text-muted-foreground hover:border-border hover:text-foreground rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Next →
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="py-24 text-center border border-border/30 rounded-2xl bg-secondary/10 animate-fade-in-up">
            <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
              <FilmStrip size={28} weight="duotone" className="text-muted-foreground/30" />
            </div>
            <p className="text-sm text-muted-foreground mb-1">
              {profile?.in_pool ? "No recordings from this performer yet." : "No recordings found for this performer."}
            </p>
            <p className="text-xs text-muted-foreground/40">
              {profile?.in_pool
                ? "They're queued in our recording fleet — recordings will appear here as soon as one is captured and archived."
                : "Recordings will appear here once they're archived."}
            </p>
          </div>
        )}

        {similarPerformers.length > 0 && (
          <section className="mt-14 border-t border-border/50 pt-10">
            <div className="flex items-center justify-between mb-6">
              <h2 className="flex items-center gap-2 text-xs uppercase tracking-[0.25em] text-muted-foreground font-semibold">
                <UsersThree size={14} weight="duotone" className="text-primary" />
                Similar performers
              </h2>
              <Link
                href="/performers"
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                Directory →
              </Link>
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-y-6 gap-x-3">
              {similarPerformers.map((performer) => (
                <Link
                  key={performer.username}
                  href={`/performers/${encodeURIComponent(performer.username)}`}
                  className="group flex flex-col items-center gap-2 text-center focus-visible:outline-none"
                >
                  <div className="w-16 h-16 rounded-full overflow-hidden ring-2 ring-border/50 bg-secondary transition-all duration-200 group-hover:ring-primary/60 group-focus-visible:ring-primary/60">
                    {performer.latest_thumbnail ? (
                      <img
                        src={proxyUrl(performer.latest_thumbnail) ?? undefined}
                        alt={performer.username}
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover object-top"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <span className="text-sm font-black text-muted-foreground/30 uppercase">
                          {performer.username.slice(0, 2)}
                        </span>
                      </div>
                    )}
                  </div>
                  <span className="w-full text-xs text-muted-foreground group-hover:text-foreground truncate transition-colors">
                    {performer.username}
                  </span>
                  <span className="text-[10px] text-muted-foreground/50 tabular-nums">
                    {performer.recording_count} recording{performer.recording_count === 1 ? "" : "s"}
                  </span>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
