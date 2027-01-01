package processnode

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/uploader"
)

const (
	clipWorkerJobTimeout    = 8 * time.Minute
	clipWorkerSourceTimeout = 150 * time.Second
	clipWorkerMaxErrLen     = 1000
)

// clipSourceHostPriority prefers hosts that are known fast/range-capable for
// ffmpeg remote seeks. Unknown hosts remain eligible after these.
var clipSourceHostPriority = []string{
	"MewPocket",
	"Catbox",
	"AnonDrop",
	"FileDitch",
	"GoFileMaster",
}

// clipPageOnlyHosts are archive hosts whose recorded links point at embed/page
// HTML rather than a media stream. ffmpeg cannot cut them directly, so trying
// them just burns the per-source timeout. Behave as if they were absent unless
// the stored URL itself is an obvious direct media URL.
var clipPageOnlyHosts = map[string]bool{
	"gofile":      true,
	"doodstream":  true,
	"streamtape":  true,
	"voe.sx":      true,
	"voe":         true,
	"vidara":      true,
	"dropload":    true,
	"uqload":      true,
	"vikingfile":  true,
	"peestream":   true,
	"filehost":    true,
	"mixdrop":     true,
	"asiastream":  true,
	"lulustream":  true,
	"streamain":   true,
	"savefiles":   true,
	"buzzheavier": true,
	"uploadg":     true,
	"anonmp4":     true,
	"videro":      true,
	"upload18":    true,
	"freedl":      true,
}

// looksLikeDirectMediaURL reports whether a URL ends in a media container or
// explicitly requests a download. Used to keep legitimate direct links from
// hosts that normally serve HTML pages.
func looksLikeDirectMediaURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	p := strings.ToLower(u.Path)
	for _, ext := range []string{".mp4", ".m4v", ".mov", ".webm", ".mkv", ".ts", ".m3u8"} {
		if strings.HasSuffix(p, ext) {
			return true
		}
	}
	q := strings.ToLower(u.RawQuery)
	return strings.Contains(q, "download=true") || strings.Contains(q, "download=1")
}

func skipUncuttableClipSource(l database.RecordingSourceLink) bool {
	u := strings.TrimSpace(l.URL)
	if u == "" || isUnplayableMirrorURL(u) {
		return true
	}
	host := strings.ToLower(strings.TrimSpace(l.Host))
	if clipPageOnlyHosts[host] && !looksLikeDirectMediaURL(u) {
		return true
	}
	return false
}

// resolveClipSource turns a stored playback/journal link into an ffmpeg-cuttable
// URL. AnonDrop links are public pages that embed a direct Range-capable file
// URL; MewPocket/Catbox/FileDitch/GoFileMaster links are already direct.
func resolveClipSource(ctx context.Context, sourceURL string) (string, string, error) {
	u, err := url.Parse(strings.TrimSpace(sourceURL))
	if err != nil {
		return sourceURL, "", nil
	}
	host := strings.ToLower(u.Hostname())
	if host == "anondrop.net" || strings.HasSuffix(host, ".anondrop.net") {
		rctx, cancel := context.WithTimeout(ctx, 60*time.Second)
		defer cancel()
		hclient := &http.Client{
			Timeout: 60 * time.Second,
			Transport: &http.Transport{
				DialContext:           uploader.DohDialContext,
				TLSHandshakeTimeout:   20 * time.Second,
				ResponseHeaderTimeout: 60 * time.Second,
			},
		}
		direct, referer, rerr := uploader.ResolveAnonDropDirectURL(rctx, hclient, sourceURL)
		if rerr != nil {
			return "", "", rerr
		}
		headers := "User-Agent: Mozilla/5.0\r\n"
		if referer != "" {
			headers += "Referer: " + referer + "\r\n"
		}
		return direct, headers, nil
	}
	return sourceURL, "", nil
}

func prioritizeRecordingSources(links []database.RecordingSourceLink) []string {
	rank := make(map[string]int, len(clipSourceHostPriority))
	for i, h := range clipSourceHostPriority {
		rank[strings.ToLower(h)] = i
	}
	sorted := make([]database.RecordingSourceLink, 0, len(links))
	for _, l := range links {
		if skipUncuttableClipSource(l) {
			continue
		}
		sorted = append(sorted, l)
	}
	sort.SliceStable(sorted, func(i, j int) bool {
		ri, iok := rank[strings.ToLower(strings.TrimSpace(sorted[i].Host))]
		rj, jok := rank[strings.ToLower(strings.TrimSpace(sorted[j].Host))]
		if iok && jok {
			return ri < rj
		}
		if iok != jok {
			return iok
		}
		return false
	})
	seen := make(map[string]bool, len(sorted))
	out := make([]string, 0, len(sorted))
	for _, l := range sorted {
		u := strings.TrimSpace(l.URL)
		if u == "" || isUnplayableMirrorURL(u) || seen[u] {
			continue
		}
		seen[u] = true
		out = append(out, u)
	}
	return out
}

func clipJobShouldRetry(attempt, maxAttempts int) bool {
	if maxAttempts <= 0 {
		maxAttempts = 3
	}
	return attempt < maxAttempts
}

func uploadClipPoster(ctx context.Context, jpgPath string) string {
	if st, err := os.Stat(jpgPath); err != nil || st.Size() == 0 {
		return ""
	}
	uploadWithTimeout := func(fn func() (string, error)) string {
		ch := make(chan string, 1)
		go func() {
			link, err := fn()
			if err != nil {
				ch <- ""
				return
			}
			ch <- strings.TrimSpace(link)
		}()
		select {
		case link := <-ch:
			return link
		case <-time.After(highlightHostTimeout):
			return ""
		case <-ctx.Done():
			return ""
		}
	}
	if link := uploadWithTimeout(func() (string, error) {
		return uploader.NewMewPocketUploader().Upload(jpgPath)
	}); link != "" {
		return link
	}
	return uploadWithTimeout(func() (string, error) {
		return uploader.NewCatboxUploader().Upload(jpgPath)
	})
}

func failClipAttempt(client *database.Client, clip *database.Clip, job *database.ClipJob, cause error) error {
	msg := cause.Error()
	if len(msg) > clipWorkerMaxErrLen {
		msg = msg[:clipWorkerMaxErrLen]
	}
	if client != nil && clip != nil && clip.PerformerUsername != "" {
		_ = client.SaveLogBestEffort(&database.ChannelLog{
			Username:   clip.PerformerUsername,
			LogLevel:   "warn",
			Message:    fmt.Sprintf("clipworker: clip %s failed: %s", clip.ID, msg),
			InstanceID: "clipworker",
		})
	}
	retry := clipJobShouldRetry(job.Attempts, job.MaxAttempts)
	var clipErr error
	if clip != nil && clip.ID != "" {
		status := "failed"
		if retry {
			status = "queued"
		}
		clipErr = client.UpdateClip(clip.ID, map[string]any{"status": status, "error": msg})
	}
	var jobErr error
	if retry {
		jobErr = client.FailClipJob(job.ClipID, msg, clipRetryDelay(job.Attempts))
	} else {
		jobErr = client.FailClipJob(job.ClipID, msg, 0)
	}
	if jobErr != nil {
		return fmt.Errorf("%w (also failed to update job: %v)", cause, jobErr)
	}
	if clipErr != nil {
		return fmt.Errorf("%w (also failed to update clip: %v)", cause, clipErr)
	}
	return cause
}

// processClaimedClipJob runs one claimed job to completion until the first
// recoverable failure. Location-dependent retries are rescheduled via
// clip_jobs.available_at; terminal failures mark both the clip and job failed.
func processClaimedClipJob(ctx context.Context, client *database.Client, job *database.ClipJob, logf, warnf func(string, ...any)) error {
	clip, err := client.GetClip(job.ClipID)
	if err != nil {
		return failClipAttempt(client, nil, job, fmt.Errorf("load clip %s: %w", job.ClipID, err))
	}
	if clip == nil {
		_ = client.FailClipJob(job.ClipID, "clip not found or deleted", 0)
		return fmt.Errorf("clip %s not found or deleted", job.ClipID)
	}
	if clip.Status == "ready" && strings.TrimSpace(clip.ClipURL) != "" {
		if err := client.CompleteClipJob(job.ClipID); err != nil {
			return fmt.Errorf("complete ready clip job %s: %w", job.ClipID, err)
		}
		return nil
	}
	if clip.RecordingID == "" {
		return failClipAttempt(client, clip, job, errors.New("clip has no source recording"))
	}

	links, err := client.GetRecordingSourceLinks(clip.RecordingID)
	if err != nil {
		return failClipAttempt(client, clip, job, fmt.Errorf("load recording links: %w", err))
	}
	sources := prioritizeRecordingSources(links)
	if len(sources) == 0 {
		return failClipAttempt(client, clip, job, errors.New("recording has no playback links yet"))
	}
	isShowreel := clip.Kind == "showreel"
	if isShowreel {
		if err := validateShowreelSegments(clip.Segments, 0); err != nil {
			return failClipAttempt(client, clip, job, err)
		}
	}

	jobCtx, cancel := context.WithTimeout(ctx, clipWorkerJobTimeout)
	defer cancel()

	tmpDir, err := os.MkdirTemp("", "clipjob-*")
	if err != nil {
		return failClipAttempt(client, clip, job, fmt.Errorf("mkdir temp: %w", err))
	}
	defer os.RemoveAll(tmpDir)
	outMP4 := filepath.Join(tmpDir, "clip.mp4")
	outJPG := filepath.Join(tmpDir, "clip.jpg")

	var lastCutErr error
	for idx, sourceURL := range sources {
		if jobCtx.Err() != nil {
			break
		}
		_ = os.Remove(outMP4)
		_ = os.Remove(outJPG)
		// Bound each source separately so one dead/slow mirror cannot consume
		// the whole job budget and prevent trying the next (often AnonDrop) link.
		// The final source may use whatever remains of the job budget.
		srcCtx := jobCtx
		var srcCancel context.CancelFunc = func() {}
		if idx < len(sources)-1 {
			srcCtx, srcCancel = context.WithTimeout(jobCtx, clipWorkerSourceTimeout)
		}
		resolvedURL, headers, rerr := resolveClipSource(srcCtx, sourceURL)
		if rerr != nil {
			srcCancel()
			lastCutErr = rerr
			warnf("clipworker: resolve failed for %s from %s: %v", clip.ID, sourceURL, rerr)
			continue
		}
		var sizeBytes int64
		var cutErr error
		if isShowreel {
			sizeBytes, cutErr = cutShowreelClipWithHeaders(srcCtx, resolvedURL, headers, clip.Segments, outMP4, outJPG)
		} else {
			sizeBytes, cutErr = cutClipWithHeaders(srcCtx, resolvedURL, headers, clip.StartSec, clip.DurationSec, outMP4, outJPG)
		}
		srcCancel()
		if cutErr != nil {
			lastCutErr = cutErr
			warnf("clipworker: cut failed for %s from %s: %v", clip.ID, sourceURL, cutErr)
			continue
		}
		primaryURL, mirrors := uploadHighlightMirrors(jobCtx, outMP4)
		if primaryURL == "" {
			return failClipAttempt(client, clip, job, errors.New("all clip upload hosts failed"))
		}
		thumbURL := uploadClipPoster(jobCtx, outJPG)
		if thumbURL == "" {
			// Poster hosts can be temporarily blocked (Catbox 412 without a
			// proxy, MewPocket outage). Fall back to the recording thumbnail so
			// a ready clip never ships with an empty poster.
			if rec, rerr := client.GetRecordingByID(clip.RecordingID); rerr == nil && rec != nil {
				thumbURL = strings.TrimSpace(rec.ThumbnailURL)
				if thumbURL == "" && strings.HasSuffix(rec.Filename, ".merged.mp4") {
					base := strings.TrimSuffix(rec.Filename, ".merged.mp4")
					if baseRec, berr := client.GetRecording(base); berr == nil && baseRec != nil {
						thumbURL = strings.TrimSpace(baseRec.ThumbnailURL)
					}
				}
			}
			// Merged recordings have no thumbnail of their own. Fall back to the
			// performer's latest recording that does have one so the clip card
			// still shows a poster instead of a blank/black tile.
			if thumbURL == "" && clip.PerformerUsername != "" {
				if recs, lerr := client.GetRecordingsByUsername(clip.PerformerUsername); lerr == nil {
					for _, r := range recs {
						if t := strings.TrimSpace(r.ThumbnailURL); t != "" {
							thumbURL = t
							break
						}
					}
				}
			}
		}
		readyUpdate := map[string]any{
			"status":       "ready",
			"clip_url":     primaryURL,
			"clip_mirrors": mirrors,
			"thumb_url":    thumbURL,
			"size_bytes":   sizeBytes,
			"error":        nil,
		}
		// Ensure every rendered clip carries the shared feature vector. Clips
		// generated by the live highlights/backfill paths already store it;
		// older queued backlog clips (or retries) get engagement-derived
		// features here so the live trainer can use them. Non-fatal.
		if len(clip.FeatureJSON) == 0 {
			if rec, rerr := client.GetRecordingByID(clip.RecordingID); rerr == nil && rec != nil {
				if features, ok := computeEngagementClipFeatures(client, rec, clip.StartSec, clip.DurationSec); ok && len(features) > 0 {
					readyUpdate["feature_json"] = features
				}
			}
		}
		if uerr := client.UpdateClip(clip.ID, readyUpdate); uerr != nil {
			return failClipAttempt(client, clip, job, fmt.Errorf("mark clip ready: %w", uerr))
		}
		if cerr := client.CompleteClipJob(job.ClipID); cerr != nil {
			warnf("clipworker: clip %s ready but job completion update failed: %v", clip.ID, cerr)
		}
		msg := fmt.Sprintf("clipworker: clip %s ready (%.1f MB, %d hosts, attempt %d)", clip.ID, float64(sizeBytes)/(1<<20), len(mirrors), job.Attempts)
		if logf != nil {
			logf("%s", msg)
		}
		_ = client.SaveLogBestEffort(&database.ChannelLog{
			Username:   clip.PerformerUsername,
			LogLevel:   "info",
			Message:    msg,
			InstanceID: "clipworker",
		})
		return nil
	}
	if lastCutErr == nil {
		lastCutErr = errors.New("no source URL could be cut")
	}
	return failClipAttempt(client, clip, job, fmt.Errorf("all source URLs failed: %w", lastCutErr))
}

// enqueueQueuedRecordingClips creates clip_jobs for every queued clip attached
// to recordingID. It runs after the recording's playback links have been
// persisted so the clipworker can cut from an available mirror immediately.
// Failures are non-fatal: they are logged and the next processing retry or
// backfill pass will enqueue again.
func enqueueQueuedRecordingClips(
	client *database.Client,
	recordingID string,
	logf, warnf func(string, ...any),
) {
	if client == nil || strings.TrimSpace(recordingID) == "" {
		return
	}
	if warnf == nil {
		warnf = logf
	}
	clips, err := client.ListClipsByRecording(recordingID)
	if err != nil {
		if warnf != nil {
			warnf("clips: cannot list queued clips for recording %s: %v", recordingID, err)
		}
		return
	}
	for _, clip := range clips {
		if clip.ID == "" || clip.Status != "queued" || strings.TrimSpace(clip.ClipURL) != "" {
			continue
		}
		if err := client.EnqueueClipJob(clip.ID, time.Time{}); err != nil {
			if warnf != nil {
				warnf("clips: enqueue job failed for %s: %v", clip.ID, err)
			}
			continue
		}
		if logf != nil {
			logf("clips: queued job for clip %s (%s %ds)", clip.ID, clip.Kind, int(clip.StartSec))
		}
	}
}

// RunClipWorkerOnce claims and processes at most one job. processed is false
// when the queue had nothing due.
func RunClipWorkerOnce(ctx context.Context, client *database.Client, workerID string, logf, warnf func(string, ...any)) (processed bool, err error) {
	if client == nil {
		return false, errors.New("database client is nil")
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	if warnf == nil {
		warnf = logf
	}
	job, err := client.ClaimClipJob(workerID)
	if err != nil {
		return false, fmt.Errorf("claim clip job: %w", err)
	}
	if job == nil {
		return false, nil
	}
	if logf != nil {
		logf("clipworker: claimed clip %s (attempt %d/%d)", job.ClipID, job.Attempts, job.MaxAttempts)
	}
	return true, processClaimedClipJob(ctx, client, job, logf, warnf)
}
