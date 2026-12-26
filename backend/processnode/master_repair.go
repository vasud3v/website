package processnode

import (
	"os"
	"strings"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/server"
	"github.com/teacat/chaturbate-dvr/uploader"
)

// Bounded, single-worker background backfill for durable primary master copies
// that were skipped at recording time (for example Uploadg when its per-key
// daily upload cap was exhausted). The processor still has the verified raw
// master cached while it runs the job; the task holds an active-cache reference
// so pruneCache cannot evict the file while the upload is queued/running.

type masterRepairTask struct {
	queueKey string
	client   *database.Client
	job      *database.ProcessingJob
	path     string
	size     int64
	logf     func(string, ...any)
	warnf    func(string, ...any)
	retries  int
}

// masterRepairQueueWait bounds how long a backfill task may wait for a queue
// slot when the single repair worker is saturated. Kept for compatibility; the
// queue no longer drops tasks on timeout (dropping loses durable-master
// backfills under rate-limit pressure).
const masterRepairQueueWait = 20 * time.Minute

const (
	// masterRepairRetryDelay gives a rate-limited/buffer-full host time to
	// recover before retrying a missing durable-master backfill.
	masterRepairRetryDelay = 20 * time.Minute
	// masterRepairMaxRetries bounds how long an active-cache reference is kept
	// for a single repair so a permanently failing host cannot pin disk forever.
	masterRepairMaxRetries = 6
)

var (
	masterRepairOnce   sync.Once
	// Larger buffer absorbs bursts when a host is rate-limited without
	// spawning unbounded waiting goroutines in the common case.
	masterRepairQueue  = make(chan masterRepairTask, 256)
	masterRepairMu     sync.Mutex
	masterRepairQueued = map[string]bool{}
)

func masterMissingDurableHosts(client *database.Client, job *database.ProcessingJob, size int64) ([]string, error) {
	if job == nil || job.FileHash == "" {
		return nil, nil
	}
	entries, err := client.GetMasterJournalEntriesByHash(job.FileHash)
	if err != nil {
		return nil, err
	}
	present := map[string]bool{}
	for _, e := range entries {
		if e.Link != "" {
			present[e.Host] = true
		}
	}
	mu := uploader.NewMastersUploader()
	primary := mu.PrimaryHostsForSize(size)
	missing := make([]string, 0, len(primary))
	for _, h := range primary {
		if uploader.IsDurableMasterHost(h) && !present[h] {
			missing = append(missing, h)
		}
	}
	return missing, nil
}

func scheduleMasterRepair(client *database.Client, job *database.ProcessingJob, localPath string, fileSize int64, logf, warnf func(string, ...any)) {
	if client == nil || job == nil || job.FileHash == "" || localPath == "" {
		return
	}
	st, err := os.Stat(localPath)
	if err != nil || st.Size() == 0 {
		return
	}
	if fileSize <= 0 {
		fileSize = st.Size()
	}
	missing, err := masterMissingDurableHosts(client, job, fileSize)
	if err != nil || len(missing) == 0 {
		return
	}
	key := job.FileHash + ":" + strings.Join(missing, ",")
	masterRepairMu.Lock()
	if masterRepairQueued[key] {
		masterRepairMu.Unlock()
		return
	}
	masterRepairQueued[key] = true
	masterRepairMu.Unlock()

	// Hold an active-cache reference from enqueue time until the upload
	// finishes so pruneCache cannot remove this master while the task waits.
	acquireActiveCache(localPath)
	task := masterRepairTask{
		queueKey: key,
		client:   client,
		job:      job,
		path:     localPath,
		size:     fileSize,
		logf:     logf,
		warnf:    warnf,
	}
	masterRepairOnce.Do(func() {
		go func() {
			for t := range masterRepairQueue {
				runMasterRepair(t)
			}
		}()
	})
	select {
	case masterRepairQueue <- task:
		logf("repair: queued backfill for %s -> %s", job.Filename, strings.Join(missing, ","))
	default:
		// The single repair worker is busy (often Uploadg buffer-full/rate-limit).
		// Never drop: missing durable-master backfills are not recoverable from an
		// in-memory queue. Wait in the background, keeping the active-cache ref and
		// dedup key until the task is actually queued.
		go func() {
			waited := time.Duration(0)
			for {
				timer := time.NewTimer(masterRepairQueueWait)
				select {
				case masterRepairQueue <- task:
					timer.Stop()
					if waited > 0 {
						logf("repair: queued backfill for %s -> %s (after waiting %s for a slot)", job.Filename, strings.Join(missing, ","), waited.Round(time.Second))
					} else {
						logf("repair: queued backfill for %s -> %s (after waiting for a slot)", job.Filename, strings.Join(missing, ","))
					}
					return
				case <-timer.C:
					waited += masterRepairQueueWait
					warnf("repair: queue still saturated after %s; keeping backfill pending for %s -> %s (not dropped)", waited, job.Filename, strings.Join(missing, ","))
				}
			}
		}()
	}
}

func masterRepairStatus(err error) string {
	if err == nil {
		return "success"
	}
	if strings.Contains(strings.ToLower(err.Error()), "daily upload budget exhausted") {
		return "skipped_quota"
	}
	return "failed"
}

func isTransientRepairError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "status 422") ||
		strings.Contains(msg, "status 423") ||
		strings.Contains(msg, "status 409") ||
		strings.Contains(msg, "already being finalized") ||
		strings.Contains(msg, "pending resumable upload buffer limit") ||
		strings.Contains(msg, "429") ||
		strings.Contains(msg, "rate limit") ||
		strings.Contains(msg, "too many requests") ||
		strings.Contains(msg, "backed off") ||
		strings.Contains(msg, "slot busy") ||
		strings.Contains(msg, "budget full") ||
		strings.Contains(msg, "status 5") ||
		strings.Contains(msg, "error code: 524")
}

func runMasterRepair(task masterRepairTask) {
	completed := false
	defer func() {
		if !completed {
			return
		}
		releaseActiveCache(task.path)
		masterRepairMu.Lock()
		delete(masterRepairQueued, task.queueKey)
		masterRepairMu.Unlock()
	}()
	if task.logf == nil {
		task.logf = func(string, ...any) {}
	}
	if task.warnf == nil {
		task.warnf = func(string, ...any) {}
	}
	if st, err := os.Stat(task.path); err != nil || st.Size() == 0 {
		completed = true
		return
	}
	missing, err := masterMissingDurableHosts(task.client, task.job, task.size)
	if err != nil || len(missing) == 0 {
		completed = true
		return
	}
	mu := uploader.NewMastersUploader()
	results := mu.UploadTo(task.path, missing)
	retryable := false
	for _, r := range results {
		status := masterRepairStatus(r.Error)
		errMsg := ""
		if r.Error != nil {
			errMsg = r.Error.Error()
			if isTransientRepairError(r.Error) {
				retryable = true
			}
			task.warnf("repair: [%s] %s failed: %s", r.Host, task.job.Filename, errMsg)
		} else {
			task.logf("repair: [%s] %s backfilled - %s", r.Host, task.job.Filename, r.DownloadLink)
		}
		if task.job.FileHash != "" {
			if status != "success" {
				// Never overwrite an existing success row with a repair failure.
				if entries, jerr := server.LoadJournalByHash(task.job.FileHash); jerr == nil {
					existing := false
					for _, e := range entries {
						if e.Host == r.Host && e.Status == "success" {
							existing = true
							break
						}
					}
					if existing {
						continue
					}
				}
			}
			if jerr := server.SaveJournalEntryWithAccount(task.job.FileHash, task.job.Filename, r.Host, status, r.DownloadLink, r.AccountKey, task.size, errMsg); jerr != nil {
				task.warnf("repair: journal write failed for %s/%s: %v", task.job.Filename, r.Host, jerr)
			}
		}
	}
	if retryable && task.retries < masterRepairMaxRetries {
		task.retries++
		task.warnf("repair: %s backfill deferred for %s (retry %d/%d in %s; cache kept)",
			task.job.Filename, strings.Join(missing, ","), task.retries, masterRepairMaxRetries, masterRepairRetryDelay)
		go func() {
			timer := time.NewTimer(masterRepairRetryDelay)
			defer timer.Stop()
			<-timer.C
			masterRepairQueue <- task // keeps dedup key + active-cache ref until queued
		}()
		return
	}
	completed = true
}
