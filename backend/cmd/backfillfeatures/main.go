// Command backfillfeatures populates public.clips.feature_json for existing
// ready clips created before the ML feature contract was deployed. By default
// it uses the stored per-second engagement buckets; pass -analyze to sample
// remote motion/audio from each recording's playback mirror.
//
// Usage:
//
//	go run ./cmd/backfillfeatures [-limit 500] [-analyze] [-dry-run]
package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/processnode"
)

func main() {
	limit := flag.Int("limit", 500, "max clips to update per pass (0 = server default)")
	analyze := flag.Bool("analyze", false, "sample remote motion/audio for each recording (slow)")
	dryRun := flag.Bool("dry-run", false, "compute features without writing them")
	flag.Parse()

	url := strings.TrimSpace(os.Getenv("SUPABASE_URL"))
	key := strings.TrimSpace(os.Getenv("SUPABASE_SERVICE_ROLE_KEY"))
	if url == "" || key == "" {
		log.Fatal("backfillfeatures: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
	}
	client := database.NewClient(strings.TrimRight(url, "/"), key)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logf := func(format string, args ...any) { log.Printf(format, args...) }
	warnf := func(format string, args ...any) { log.Printf("[WARN] "+format, args...) }

	stats, err := processnode.BackfillClipFeatures(ctx, client, processnode.BackfillFeaturesOptions{
		Limit:   *limit,
		Analyze: *analyze,
		DryRun:  *dryRun,
	}, logf, warnf)
	logf("backfillfeatures: seen=%d updated=%d skipped_timeline=%d errors=%d",
		stats.Seen, stats.Updated, stats.SkippedTimeline, stats.Errors)
	if err != nil {
		log.Fatalf("backfillfeatures: %v", err)
	}
}
