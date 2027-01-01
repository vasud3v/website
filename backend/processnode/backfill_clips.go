package processnode

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

// BackfillClipsOptions controls a backfill pass over existing recordings.
type BackfillClipsOptions struct {
	Username string // empty = all performers
	Limit    int    // max recordings to queue clips for (0 = unlimited)
	Moments  int    // max clips per recording (default 3)
	Analyze  bool   // analyze remote motion/audio when engagement is missing
	Force    bool   // queue clips even when the recording already has auto clips
	DryRun   bool   // report what would be queued without writing
}

// BackfillClipsStats summarizes one backfill pass.
type BackfillClipsStats struct {
	RecordingsSeen   int
	RecordingsQueued int
	ClipsQueued      int
	SkippedShort     int
	SkippedExisting  int
	SkippedNoSignal  int
	SkippedNoSource  int
	SkippedLimit     int
	Errors           int
}

func engagementHasSignal(buckets []database.EngagementBucket) bool {
	for _, b := range buckets {
		if b.TipTokens > 0 || b.UniqueTippers > 0 || b.UniqueChatters > 0 ||
			b.MsgCount > 0 || b.EmojiCount > 0 || b.HypeScore > 0 ||
			b.GoalHit || b.ViewerCount > 0 {
			return true
		}
	}
	return false
}

func recordingHasAutoClip(clips []database.Clip) bool {
	for _, c := range clips {
		if c.Kind == "auto_highlight" || c.Kind == "auto_moment" {
			return true
		}
	}
	return false
}

func recordingHasClipNear(clips []database.Clip, startSec float64) bool {
	for _, c := range clips {
		if c.Kind != "auto_highlight" && c.Kind != "auto_moment" {
			continue
		}
		if math.Abs(c.StartSec-startSec) < 2.5 {
			return true
		}
	}
	return false
}

// BackfillClips queues auto_moment clips for existing recordings using their
// stored playback links. By default it scores from the compact engagement
// buckets (recording_engagement) captured when the recording was processed.
// With Analyze=true it also samples remote motion/audio for recordings that
// lack engagement data. Clips are created in "queued" status and their jobs are
// enqueued immediately for cmd/clipworker.
func BackfillClips(
	ctx context.Context,
	client *database.Client,
	opts BackfillClipsOptions,
	logf, warnf func(string, ...any),
) (BackfillClipsStats, error) {
	if client == nil {
		return BackfillClipsStats{}, fmt.Errorf("database client is nil")
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	if warnf == nil {
		warnf = logf
	}
	moments := opts.Moments
	if moments <= 0 {
		moments = highlightMomentsPerRecord
	}
	if moments > 10 {
		moments = 10
	}

	var (
		recordings []database.Recording
		err        error
	)
	username := strings.TrimSpace(opts.Username)
	if username != "" {
		recordings, err = client.GetRecordingsByUsername(username)
	} else {
		recordings, err = client.GetAllRecordings()
	}
	if err != nil {
		return BackfillClipsStats{}, fmt.Errorf("load recordings: %w", err)
	}

	var stats BackfillClipsStats
	for _, rec := range recordings {
		if ctx.Err() != nil {
			return stats, ctx.Err()
		}
		stats.RecordingsSeen++
		if opts.Limit > 0 && stats.RecordingsQueued >= opts.Limit {
			stats.SkippedLimit++
			continue
		}
		if strings.TrimSpace(rec.ID) == "" || strings.TrimSpace(rec.Username) == "" {
			continue
		}
		if rec.Duration < highlightMinVideoSec {
			stats.SkippedShort++
			continue
		}

		existing, cerr := client.ListClipsByRecording(rec.ID)
		if cerr != nil {
			// The clips table is required; abort so an unapplied migration is
			// obvious instead of silently skipping every recording.
			return stats, fmt.Errorf("clips table unavailable for %s (apply migrations 036/037?): %w", rec.ID, cerr)
		}
		if !opts.Force && recordingHasAutoClip(existing) {
			stats.SkippedExisting++
			continue
		}

		links, lerr := client.GetRecordingSourceLinks(rec.ID)
		if lerr != nil {
			warnf("backfillclips: source links failed for %s: %v", rec.Filename, lerr)
			stats.Errors++
			continue
		}
		sources := prioritizeRecordingSources(links)
		if len(sources) == 0 {
			stats.SkippedNoSource++
			continue
		}

		buckets, berr := client.GetEngagementForRecording(rec.Filename, rec.Username, parseRecordingTimestamp(rec.Timestamp), rec.Duration)
		if berr != nil {
			warnf("backfillclips: engagement unavailable for %s: %v", rec.Filename, berr)
		}

		quality := frameQualityStats{}
		audio := audioFeatureSet{}
		sourceLabel := "backfill_engagement"
		useEngagement := engagementHasSignal(buckets)

		if !useEngagement && !opts.Analyze {
			stats.SkippedNoSignal++
			continue
		}
		if opts.Analyze {
			// Optional slow path: sample motion/audio from the best mirror. When
			// engagement exists too, combine both modalities instead of replacing
			// one with the other.
			actx, cancel := context.WithTimeout(ctx, 10*time.Minute)
			q, qerr := analyzeMotionScore(actx, sources[0])
			if qerr != nil {
				cancel()
				if !useEngagement {
					warnf("backfillclips: remote motion analysis failed for %s: %v", rec.Filename, qerr)
					stats.Errors++
					continue
				}
				warnf("backfillclips: remote motion analysis skipped for %s, using engagement only: %v", rec.Filename, qerr)
			} else {
				audio = analyzeAudioFeatures(actx, sources[0])
				cancel()
				quality = q
				if useEngagement {
					sourceLabel = "backfill_engagement_av"
				} else {
					sourceLabel = "backfill_motion"
				}
			}
		}

		selection := selectMomentWindowsFull(quality, audio, buckets, rec.Duration, moments)
		peaks := selection.Peaks
		if len(peaks) == 0 {
			stats.SkippedNoSignal++
			continue
		}

		if opts.DryRun {
			for _, p := range peaks {
				if recordingHasClipNear(existing, float64(p.StartSec)) {
					continue
				}
				logf("backfillclips: would queue %s at %ds (score=%.3f reason=%s source=%s)",
					rec.Filename, p.StartSec, p.Score, p.Reason, sourceLabel)
				stats.ClipsQueued++
			}
			stats.RecordingsQueued++
			continue
		}

		persistMomentCandidates(client, rec.ID, rec.Username, selection, logf, warnf)
		queuedForRecording := 0
		for _, p := range peaks {
			start := float64(p.StartSec)
			if recordingHasClipNear(existing, start) {
				continue
			}
			duration := p.DurationSec
			if duration <= 0 {
				duration = highlightDurationSec
			}
			saved, serr := client.SaveClip(database.Clip{
				PerformerUsername: rec.Username,
				RecordingID:       rec.ID,
				Kind:              "auto_moment",
				Source:            sourceLabel,
				StartSec:          start,
				DurationSec:       float64(duration),
				Score:             p.Score,
				HeuristicScore:    p.HeuristicScore,
				ModelVersion:      p.ModelVersion,
				FeatureJSON:       p.Features,
				Reason:            p.Reason,
				Status:            "queued",
			})
			if serr != nil {
				warnf("backfillclips: save clip failed for %s at %ds: %v", rec.Filename, p.StartSec, serr)
				stats.Errors++
				continue
			}
			if saved == nil || saved.ID == "" {
				warnf("backfillclips: save clip returned no id for %s at %ds", rec.Filename, p.StartSec)
				stats.Errors++
				continue
			}
			if jerr := client.EnqueueClipJob(saved.ID, time.Time{}); jerr != nil {
				warnf("backfillclips: enqueue job failed for clip %s: %v", saved.ID, jerr)
				stats.Errors++
				continue
			}
			existing = append(existing, *saved)
			stats.ClipsQueued++
			queuedForRecording++
		}
		if queuedForRecording > 0 {
			stats.RecordingsQueued++
			logf("backfillclips: queued %d clip(s) for %s (%ds)", queuedForRecording, rec.Filename, int(rec.Duration))
		} else {
			stats.SkippedNoSignal++
		}
	}
	return stats, nil
}
