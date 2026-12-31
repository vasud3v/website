// Command commentshowreel builds comment-driven showreel clips for existing
// recordings. Timestamped comments (m:ss / h:mm:ss) are ranked by likes,
// clustered into non-overlapping windows and stored as one composite
// kind=showreel clip per recording. A clip_jobs row is queued immediately for
// cmd/clipworker, which cuts and concatenates the segments into one MP4.
//
// Usage:
//
//	go run ./cmd/commentshowreel [-username NAME] [-recording UUID] [-limit N]
//	    [-min-segments 2] [-max-segments 10] [-segment-seconds 10]
//	    [-force] [-dry-run]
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
	username := flag.String("username", "", "only process this performer (default: all performers)")
	recordingID := flag.String("recording", "", "process only this recording UUID")
	limit := flag.Int("limit", 0, "max showreels to create/update (0 = unlimited)")
	minSegments := flag.Int("min-segments", 2, "minimum timestamped-comment moments required")
	maxSegments := flag.Int("max-segments", 10, "maximum segments per showreel")
	segmentSec := flag.Float64("segment-seconds", 10, "seconds per showreel segment")
	force := flag.Bool("force", false, "rebuild existing showreel clips")
	dryRun := flag.Bool("dry-run", false, "show what would be queued without writing")
	flag.Parse()

	url := strings.TrimSpace(os.Getenv("SUPABASE_URL"))
	key := strings.TrimSpace(os.Getenv("SUPABASE_SERVICE_ROLE_KEY"))
	if url == "" || key == "" {
		log.Fatal("commentshowreel: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
	}

	client := database.NewClient(strings.TrimRight(url, "/"), key)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logf := func(format string, args ...any) { log.Printf(format, args...) }
	warnf := func(format string, args ...any) { log.Printf("[WARN] "+format, args...) }

	stats, err := processnode.CreateShowreels(ctx, client, processnode.ShowreelOptions{
		Username:       *username,
		RecordingID:    *recordingID,
		Limit:          *limit,
		MinSegments:    *minSegments,
		MaxSegments:    *maxSegments,
		SegmentSeconds: *segmentSec,
		Force:          *force,
		DryRun:         *dryRun,
	}, logf, warnf)
	logf("commentshowreel: seen=%d queued=%d updated=%d segments=%d skipped_existing=%d skipped_no_comments=%d skipped_insufficient=%d skipped_no_source=%d skipped_short=%d skipped_limit=%d errors=%d",
		stats.RecordingsSeen, stats.ShowreelsQueued, stats.ShowreelsUpdated, stats.SegmentsQueued,
		stats.SkippedExisting, stats.SkippedNoComments, stats.SkippedInsufficient,
		stats.SkippedNoSource, stats.SkippedShort, stats.SkippedLimit, stats.Errors)
	if err != nil {
		log.Fatalf("commentshowreel: %v", err)
	}
}
