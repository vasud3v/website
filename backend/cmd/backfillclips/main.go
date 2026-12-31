// Command backfillclips queues auto_moment clips for existing recordings using
// their stored playback links. By default it scores from the compact
// engagement buckets captured during processing; pass -analyze to sample
// remote motion/audio for recordings that have no engagement data.
//
// Clips are written to public.clips with status=queued and a public.clip_jobs
// row is enqueued for cmd/clipworker, which cuts and uploads them.
//
// Usage:
//
//	go run ./cmd/backfillclips [-username NAME] [-limit N] [-moments 3]
//	    [-analyze] [-force] [-dry-run]
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/processnode"
)

func main() {
	username := flag.String("username", "", "only backfill this performer (default: all performers)")
	limit := flag.Int("limit", 0, "max recordings to queue clips for (0 = unlimited)")
	moments := flag.Int("moments", 3, "max auto_moment clips per recording")
	analyze := flag.Bool("analyze", false, "analyze remote motion/audio when engagement data is missing (slow)")
	force := flag.Bool("force", false, "also backfill recordings that already have auto clips")
	dryRun := flag.Bool("dry-run", false, "show what would be queued without writing")
	flag.Parse()

	url := strings.TrimSpace(os.Getenv("SUPABASE_URL"))
	key := strings.TrimSpace(os.Getenv("SUPABASE_SERVICE_ROLE_KEY"))
	if url == "" || key == "" {
		log.Fatal("backfillclips: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
	}

	client := database.NewClient(strings.TrimRight(url, "/"), key)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logf := func(format string, args ...any) { log.Printf(format, args...) }
	warnf := func(format string, args ...any) { log.Printf("[WARN] "+format, args...) }

	stats, err := processnode.BackfillClips(ctx, client, processnode.BackfillClipsOptions{
		Username: *username,
		Limit:    *limit,
		Moments:  *moments,
		Analyze:  *analyze,
		Force:    *force,
		DryRun:   *dryRun,
	}, logf, warnf)
	logf("backfillclips: seen=%d recordings_queued=%d clips_queued=%d skipped_existing=%d skipped_no_signal=%d skipped_no_source=%d skipped_short=%d skipped_limit=%d errors=%d",
		stats.RecordingsSeen, stats.RecordingsQueued, stats.ClipsQueued,
		stats.SkippedExisting, stats.SkippedNoSignal, stats.SkippedNoSource,
		stats.SkippedShort, stats.SkippedLimit, stats.Errors)
	if err != nil {
		log.Fatalf("backfillclips: %s", fmt.Sprintf("%v", err))
	}
}
