package processnode

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

// BackfillFeaturesOptions controls a feature backfill pass over existing ready
// clips that were created before model provenance/feature storage existed.
type BackfillFeaturesOptions struct {
	Limit   int  // max clips per pass (default 500)
	Analyze bool // sample remote motion/audio instead of engagement-only
	DryRun  bool // compute but do not write
}

// BackfillFeaturesStats summarizes one feature backfill pass.
type BackfillFeaturesStats struct {
	Seen            int
	Updated         int
	SkippedTimeline int
	Errors          int
}

// computeEngagementClipFeatures returns the feature vector for a clip window
// using the recording's stored per-second engagement buckets and the shared
// timeline builder. Used by the clipworker so clips rendered from the queue
// always carry provenance features, and reused by backfill code paths.
func computeEngagementClipFeatures(client *database.Client, rec *database.Recording, startSec, durationSec float64) (map[string]float64, bool) {
	if client == nil || rec == nil || rec.Duration < highlightMinVideoSec {
		return nil, false
	}
	buckets, _ := client.GetEngagementForRecording(rec.Filename, rec.Username, parseRecordingTimestamp(rec.Timestamp), rec.Duration)
	tl, ok := buildHighlightTimelineFull(frameQualityStats{}, audioFeatureSet{}, buckets, rec.Duration)
	if !ok {
		return nil, false
	}
	start := int(math.Round(startSec))
	duration := int(math.Round(durationSec))
	if duration <= 0 {
		duration = highlightDurationSec
	}
	peakIdx := start + highlightPreRollSec
	if peakIdx >= tl.dur {
		peakIdx = tl.dur - 1
	}
	if peakIdx < 0 {
		peakIdx = 0
	}
	return tl.featuresAt(start, duration, peakIdx), true
}

// BackfillClipFeatures computes and stores clips.feature_json for existing
// ready clips using the same 16-feature contract as live generation. Without
// Analyze it uses the stored per-second engagement buckets (fast); with
// Analyze it samples motion/audio from the recording's best playback mirror.
func BackfillClipFeatures(
	ctx context.Context,
	client *database.Client,
	opts BackfillFeaturesOptions,
	logf, warnf func(string, ...any),
) (BackfillFeaturesStats, error) {
	if client == nil {
		return BackfillFeaturesStats{}, fmt.Errorf("database client is nil")
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	if warnf == nil {
		warnf = logf
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 500
	}
	clips, err := client.ListClipsMissingFeatures(limit)
	if err != nil {
		return BackfillFeaturesStats{}, fmt.Errorf("list clips missing features: %w", err)
	}
	var stats BackfillFeaturesStats
	for _, clip := range clips {
		if ctx.Err() != nil {
			return stats, ctx.Err()
		}
		stats.Seen++
		if strings.TrimSpace(clip.RecordingID) == "" {
			stats.SkippedTimeline++
			continue
		}
		rec, rerr := client.GetRecordingByID(clip.RecordingID)
		if rerr != nil || rec == nil {
			stats.Errors++
			if rerr != nil {
				warnf("backfillfeatures: recording load failed for clip %s: %v", clip.ID, rerr)
			}
			continue
		}
		buckets, berr := client.GetEngagementForRecording(rec.Filename, rec.Username, parseRecordingTimestamp(rec.Timestamp), rec.Duration)
		if berr != nil {
			warnf("backfillfeatures: engagement unavailable for %s: %v", rec.Filename, berr)
		}
		quality := frameQualityStats{}
		audio := audioFeatureSet{}
		if opts.Analyze {
			links, lerr := client.GetRecordingSourceLinks(rec.ID)
			if lerr != nil {
				warnf("backfillfeatures: source links failed for %s: %v", rec.Filename, lerr)
			}
			sources := prioritizeRecordingSources(links)
			if len(sources) > 0 {
				actx, cancel := context.WithTimeout(ctx, 10*time.Minute)
				q, qerr := analyzeMotionScore(actx, sources[0])
				if qerr == nil {
					audio = analyzeAudioFeatures(actx, sources[0])
					quality = q
				} else {
					warnf("backfillfeatures: remote analysis failed for %s: %v", rec.Filename, qerr)
				}
				cancel()
			}
		}
		tl, ok := buildHighlightTimelineFull(quality, audio, buckets, rec.Duration)
		if !ok {
			stats.SkippedTimeline++
			continue
		}
		start := int(math.Round(clip.StartSec))
		duration := int(math.Round(clip.DurationSec))
		if duration <= 0 {
			duration = highlightDurationSec
		}
		peakIdx := start + highlightPreRollSec
		if peakIdx >= tl.dur {
			peakIdx = tl.dur - 1
		}
		if peakIdx < 0 {
			peakIdx = 0
		}
		features := tl.featuresAt(start, duration, peakIdx)
		if opts.DryRun {
			logf("backfillfeatures: would update clip %s (%s @ %ds) features=%v", clip.ID, clip.PerformerUsername, start, features)
			stats.Updated++
			continue
		}
		if uerr := client.UpdateClip(clip.ID, map[string]any{"feature_json": features}); uerr != nil {
			stats.Errors++
			warnf("backfillfeatures: update failed for clip %s: %v", clip.ID, uerr)
			continue
		}
		stats.Updated++
		logf("backfillfeatures: updated clip %s (%s @ %ds)", clip.ID, clip.PerformerUsername, start)
	}
	return stats, nil
}
