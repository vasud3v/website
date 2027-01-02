package channel

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/entity"
	"github.com/teacat/chaturbate-dvr/server"
	"github.com/teacat/chaturbate-dvr/uploader"
)

// Recording-node pipeline (dedicated processing node architecture).
//
// Recording nodes no longer generate thumbnails or fan the recording out to
// the playback hosts. They:
//
//   1. upload the finished recording to EVERY primary master-archive host
//      (Uploadg, GoFileMaster, AnonDrop, Yukisbox) — stageUploadMasters
//      MewPocket is attempted only as the emergency fallback when every
//      primary master fails
//   2. persist the recording metadata and enqueue it on the processing queue —
//      stageQueueForProcessing
//   3. remove the local copy — stageRecordCleanup (the archive hosts now hold
//      the master copy; the journal keeps the master links for the processor)
//
// The dedicated processing node (role='processor', node-6) claims the queue
// row, downloads the master copy from an archive host, ffmpeg-processes it
// (faststart remux + thumbnails/sprite/preview) and uploads it to every
// playback video host.

func masterUploadErrorStatus(err error) string {
	if err == nil {
		return "success"
	}
	if strings.Contains(strings.ToLower(err.Error()), "daily upload budget exhausted") {
		return "skipped_quota"
	}
	return "failed"
}

// stageUploadMasters uploads the recording to all primary master-archive hosts
// in parallel, journaling every host result (journal-only: master links never
// flow into playback links/embed). MewPocket is the emergency fallback used
// only when every primary host produced zero verified copies. Hosts that
// already succeeded per the journal are skipped on retries.
func (p *Pipeline) stageUploadMasters(ch *Channel) error {
	filename := p.Filename
	filePath := p.FilePath

	if _, err := os.Stat(filePath); err != nil {
		ch.Error("master: file not found %s: %v", filename, err)
		return err
	}

	mu := uploader.NewMastersUploader()
	fileSizeHint := p.FileSize
	if fileSizeHint <= 0 {
		if st, statErr := os.Stat(filePath); statErr == nil {
			fileSizeHint = st.Size()
		}
	}
	// Multi-copy primary fan-out + MewPocket emergency fallback. Size-filtered:
	// hosts whose per-file ceiling this recording exceeds are skipped up front.
	primaryAvail := mu.PrimaryHostsForSize(fileSizeHint)
	fallbackAvail := mu.EmergencyFallbackHostsForSize(fileSizeHint)
	if len(primaryAvail) == 0 && len(fallbackAvail) == 0 {
		return fmt.Errorf("no master archive hosts configured for %s", filename)
	}

	// Hosts that already archived this content (journal dedup on retries).
	done := map[string]bool{}
	if p.FileHash != "" {
		if completed, err := server.LoadCompletedHosts(p.FileHash); err == nil {
			for _, h := range completed {
				if uploader.IsMasterHost(h) {
					done[h] = true
				}
			}
		}
	}

	// Only upload hosts that do not already have this content — retries
	// after a partial success would otherwise create duplicate archive copies.
	var hostsToUpload []string
	for _, h := range primaryAvail {
		if !done[h] {
			hostsToUpload = append(hostsToUpload, h)
		}
	}
	primaryAlreadyDone := false
	for _, h := range primaryAvail {
		if done[h] {
			primaryAlreadyDone = true
			break
		}
	}
	if len(hostsToUpload) == 0 && primaryAlreadyDone {
		ch.Info("master: %s already archived on primary host(s) per journal — skipping upload", filename)
		ch.SetUploadProgress("", "", 0, 0, 0, 0, 0, "", nil)
		return nil
	}
	if len(hostsToUpload) == 0 && len(fallbackAvail) == 0 {
		ch.Info("master: %s already archived on %d host(s) per journal — skipping upload", filename, len(done))
		ch.SetUploadProgress("", "", 0, 0, 0, 0, 0, "", nil)
		return nil
	}

	fileSize := p.FileSize
	if fileSize <= 0 {
		if st, err := os.Stat(filePath); err == nil {
			fileSize = st.Size()
		}
	}

	var results []uploader.UploadResult
	var mu2 sync.Mutex

	// Live per-host progress for the admin page's Active Uploads / Live Upload
	// Matrix. Recording nodes now spend their upload time in this master-archive
	// stage, so without this the UI only showed a static 5% "uploading to
	// master archive hosts" row with no hosts/bytes/speed (and an empty matrix).
	type masterHostProg struct {
		bytes int64
		total int64
		last  time.Time
	}
	var progMu sync.Mutex
	prog := make(map[string]*masterHostProg, len(hostsToUpload))
	for _, h := range hostsToUpload {
		prog[h] = &masterHostProg{total: fileSize}
	}
	mu.SetProgressCallback(func(host string, current, total int64) {
		progMu.Lock()
		hp := prog[host]
		if hp == nil {
			hp = &masterHostProg{total: fileSize}
			prog[host] = hp
		}
		if total > 0 {
			hp.total = total
		}
		now := time.Now()
		var speed float64
		if !hp.last.IsZero() && current > hp.bytes {
			if dt := now.Sub(hp.last).Seconds(); dt > 0 {
				speed = float64(current-hp.bytes) / dt
			}
		}
		hp.bytes = current
		hp.last = now

		mu2.Lock()
		doneList := make(map[string]bool, len(done))
		for h := range done {
			doneList[h] = true
		}
		mu2.Unlock()

		hosts := make([]entity.HostEntry, 0, len(hostsToUpload))
		var totalCur, totalBytes int64
		doneCount := 0
		for _, h := range hostsToUpload {
			st := prog[h]
			e := entity.HostEntry{Host: h, BytesCurrent: st.bytes, BytesTotal: st.total}
			switch {
			case doneList[h]:
				e.Status = "done"
				e.Progress = 100
				if e.BytesTotal == 0 {
					e.BytesTotal = fileSize
				}
				e.BytesCurrent = e.BytesTotal
				doneCount++
			case st.bytes > 0:
				e.Status = "uploading"
				if st.total > 0 {
					e.Progress = float64(st.bytes) / float64(st.total) * 100
				}
				if h == host && speed > 0 {
					e.Speed = formatSpeed(speed)
				}
			default:
				e.Status = "pending"
				if e.BytesTotal == 0 {
					e.BytesTotal = fileSize
				}
			}
			totalCur += e.BytesCurrent
			totalBytes += e.BytesTotal
			hosts = append(hosts, e)
		}
		pct := 0.0
		if hp.total > 0 {
			pct = float64(hp.bytes) / float64(hp.total) * 100
		}
		progMu.Unlock()

		status := fmt.Sprintf("archiving to %s (%.0f%%) — %d/%d hosts done", host, pct, doneCount, len(hostsToUpload))
		ch.SetUploadProgress(filename, status, pct, doneCount, len(hostsToUpload), totalCur, totalBytes, formatSpeed(speed), hosts)
	})
	// Seed the UI before the first byte callback arrives (slot wait + tus
	// CREATE can take a while) so the matrix shows the pending host cards now.
	seedHosts := make([]entity.HostEntry, 0, len(hostsToUpload))
	for _, h := range hostsToUpload {
		seedHosts = append(seedHosts, entity.HostEntry{Host: h, Status: "pending", BytesTotal: fileSize})
	}
	ch.SetUploadProgress(filename, fmt.Sprintf("uploading to master archive hosts — 0/%d hosts done", len(hostsToUpload)),
		0, 0, len(hostsToUpload), 0, fileSize*int64(len(hostsToUpload)), "", seedHosts)

	// Multi-copy fan-out: upload to every eligible primary master host in
	// parallel; only if all primary hosts produce zero verified copies, try
	// MewPocket as the emergency fallback. There is no early exit after the
	// first success — each host is given a chance so the processor can fail
	// over between copies when one host is quota-limited or dead.
	// hostErrs remembers the latest per-host error so we can tell real
	// failures apart from known-unavailable states (quota/backoff/disabled).
	hostErrs := map[string]error{}
	journalAttempt := func(attempt []uploader.UploadResult) bool {
		archived := false
		for _, r := range attempt {
			status := "success"
			errMsg := ""
			if r.Error != nil {
				status = masterUploadErrorStatus(r.Error)
				errMsg = r.Error.Error()
			}
			if p.FileHash != "" {
				if jErr := server.SaveJournalEntryWithAccount(p.FileHash, filename, r.Host, status, r.DownloadLink, r.AccountKey, fileSize, errMsg); jErr != nil {
					ch.Warn("master: journal write failed for [%s]: %v", r.Host, jErr)
				}
			}
			if r.Error != nil {
				ch.Warn("master: [%s] %s: %v", r.Host, filename, r.Error)
				mu2.Lock()
				hostErrs[r.Host] = r.Error
				mu2.Unlock()
				continue
			}
			ch.Info("master: [%s] archived — %s", r.Host, r.DownloadLink)
			mu2.Lock()
			done[r.Host] = true
			delete(hostErrs, r.Host)
			mu2.Unlock()
			archived = true
		}
		mu2.Lock()
		results = append(results, attempt...)
		mu2.Unlock()
		return archived
	}

	err := DoWithRetry("master-upload-"+p.FileHash, func() error {
		mu2.Lock()
		pending := make([]string, 0, len(primaryAvail))
		for _, h := range primaryAvail {
			if !done[h] {
				pending = append(pending, h)
			}
		}
		mu2.Unlock()
		if len(pending) > 0 {
			attempt := mu.UploadTo(filePath, pending)
			journalAttempt(attempt)
		}

		mu2.Lock()
		primaryOK := false
		durableOK := false
		for _, h := range primaryAvail {
			if done[h] {
				primaryOK = true
				if uploader.IsDurableMasterHost(h) {
					durableOK = true
				}
			}
		}
		fbPending := make([]string, 0, len(fallbackAvail))
		for _, h := range fallbackAvail {
			if !done[h] {
				fbPending = append(fbPending, h)
			}
		}
		fbDone := len(fallbackAvail) > 0 && done[fallbackAvail[0]]
		mu2.Unlock()
		if durableOK {
			return nil
		}

		if len(fbPending) > 0 {
			if primaryOK {
				ch.Warn("master: %s — only ephemeral GoFileMaster succeeded (no durable primary); trying emergency fallback %s", filename, fbPending[0])
			} else {
				ch.Warn("master: %s — all primary master hosts failed; trying emergency fallback %s", filename, fbPending[0])
			}
			attempt := mu.UploadTo(filePath, fbPending)
			if journalAttempt(attempt) {
				return nil
			}
		} else if fbDone {
			return nil
		}

		// If every eligible primary host was a known-unavailable state
		// (quota exhausted / probation-backoff / disabled / too-large) there is
		// nothing to retry in 3s: return a deferral so the pipeline keeps the
		// recording and retries exactly when the earliest host reopens,
		// without consuming its retry budget.
		mu2.Lock()
		errSnapshot := make(map[string]error, len(hostErrs))
		for h, e := range hostErrs {
			errSnapshot[h] = e
		}
		mu2.Unlock()
		if derr := masterDeferralFromHostErrors(primaryAvail, errSnapshot, time.Now()); derr != nil {
			return derr
		}

		if primaryOK {
			return fmt.Errorf("no durable primary master for %s (only ephemeral GoFileMaster copy; local file kept)", filename)
		}
		return fmt.Errorf("all primary master hosts failed for %s (MewPocket fallback unavailable or failed)", filename)
	}, WithUploadSem(), WithMaxAttempts(3), WithBaseBackoff(channelUploadRetryDelay),
		WithStopRetryOn(isMasterDeferredError))

	_ = results
	ch.SetUploadProgress("", "", 0, 0, 0, 0, 0, "", nil)
	return err
}

// stageQueueForProcessing persists the recording metadata (idempotent upsert)
// and enqueues the recording on the processing queue for the dedicated
// processing node.
func (p *Pipeline) stageQueueForProcessing(ch *Channel) error {
	filename := p.Filename

	timestamp := extractTimestampFromFilename(filename)
	if timestamp == "" {
		if st, err := os.Stat(p.FilePath); err == nil {
			timestamp = st.ModTime().UTC().Format("2006-01-02T15:04:05Z")
		} else {
			timestamp = time.Now().UTC().Format("2006-01-02T15:04:05Z")
		}
	}
	dur := p.Duration
	if dur <= 0 {
		dur, _ = VideoDurationSeconds(p.FilePath)
		// No wall-clock reference here: p.Duration was already clamped at
		// enqueue when the recorder knew the wall span; this fallback only
		// fires for recovery paths that carry no wall data.
	}

	// Metadata row (SaveRecordingBasics is an upsert keyed on filename; the
	// enqueue-time save already wrote it — re-saving keeps it accurate even
	// if that early save was skipped).
	if err := server.SaveRecordingBasics(
		p.Username, filename, timestamp,
		p.RoomTitle, p.Tags, p.Viewers,
		p.Gender, p.EndReason, p.Resolution, p.Framerate,
		p.FileSize, dur,
	); err != nil {
		return fmt.Errorf("save recording metadata: %w", err)
	}

	publishEmbeddableMasterLinks(ch, p.FileHash, filename)

	client := server.GetDBClient()
	if client == nil {
		return fmt.Errorf("Supabase not configured")
	}
	if err := client.EnqueueProcessingJob(&database.ProcessingJob{
		Filename: filename,
		Username: p.Username,
		FileHash: p.FileHash,
		Filesize: p.FileSize,
		Duration: dur,
	}); err != nil {
		return fmt.Errorf("enqueue processing job: %w", err)
	}
	ch.Info("pipeline: %s archived to master hosts and queued for the processing node", filename)
	return nil
}

// stageRecordCleanup removes the local recording after the master upload and
// queue hand-off succeeded. The upload journal is KEPT — it holds the master
// links the processing node downloads from.
func (p *Pipeline) stageRecordCleanup(ch *Channel) error {
	cfg := server.Config
	if cfg == nil || !cfg.DeleteLocalAfterUpload {
		ch.Info("cleanup: delete after upload disabled — keeping %s", p.Filename)
		return nil
	}
	ch.Info("cleanup: removing local file for %s (master archive holds the copy)", p.Filename)
	DeleteSidecarFiles(p.FilePath)
	if err := removeFileWithRetry(p.FilePath); err != nil {
		ch.Warn("cleanup: could not remove %s (will retry on next run): %v", p.Filename, err)
		return nil
	}
	ch.Info("cleanup: removed %s", p.Filename)
	return nil
}

// EmbedURLForLink exposes the embed-URL mapping for the processing node
// (which lives outside this package and uploads through the same hosts).
func EmbedURLForLink(host, link string) string {
	return embedURLFromLink(host, link)
}

// publishEmbeddableMasterLinks exposes live AnonDrop and MewPocket master
// copies in upload_links so viewers can play from them via /api/player before
// (or alongside) playback fan-out. Any host marked "deleted" in the journal is
// skipped, and cleanupMewPocketMaster / cleanupAnonDropMaster delete the row
// when the underlying file is reclaimed.
func publishEmbeddableMasterLinks(ch *Channel, fileHash, filename string) {
	if fileHash == "" || filename == "" {
		return
	}
	entries, err := server.LoadJournalByHash(fileHash)
	if err != nil || len(entries) == 0 {
		return
	}
	deleted := map[string]bool{}
	links := map[string]string{}
	for _, e := range entries {
		if !uploader.IsEmbeddableMasterHost(e.Host) {
			continue
		}
		if e.Status == "deleted" {
			deleted[e.Host] = true
			continue
		}
		if e.Status == "success" && e.Link != "" && links[e.Host] == "" {
			links[e.Host] = e.Link
		}
	}
	if len(links) == 0 {
		return
	}
	recID, err := server.GetRecordingID(filename)
	if err != nil || recID == "" {
		return
	}
	for host, link := range links {
		if deleted[host] {
			continue
		}
		if err := server.SaveUploadLinkByIDWithFilename(recID, host, link, filename); err != nil {
			ch.Warn("master: failed to publish %s playback link for %s: %v", host, filename, err)
			continue
		}
		ch.Info("master: published %s link for %s", host, filename)
	}
}
