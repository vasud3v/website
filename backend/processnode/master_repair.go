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
}

// masterRepairQueueWait bounds how long a backfill task may wait for a queue
// slot when the single repair worker is saturated.
const masterRepairQueueWait = 20 * time.Minute

var (
	masterRepairOnce   sync.Once
	masterRepairQueue  = make(chan masterRepairTask, 8)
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
		// The single repair worker is busy with a slow multi-GB upload. A full
		// queue must not permanently drop the only durable copy: wait for a
		// slot in the background (still holding the active-cache reference and
		// the dedup key) and give up only after a generous bound.
		go func() {
			timer := time.NewTimer(masterRepairQueueWait)
			defer timer.Stop()
			select {
			case masterRepairQueue <- task:
				logf("repair: queued backfill for %s -> %s (after waiting for a slot)", job.Filename, strings.Join(missing, ","))
			case <-timer.C:
				releaseActiveCache(localPath)
				masterRepairMu.Lock()
				delete(masterRepairQueued, key)
				masterRepairMu.Unlock()
				warnf("repair: queue still full after %s — skipped backfill for %s -> %s", masterRepairQueueWait, job.Filename, strings.Join(missing, ","))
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

func runMasterRepair(task masterRepairTask) {
	defer releaseActiveCache(task.path)
	defer func() {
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
		return
	}
	missing, err := masterMissingDurableHosts(task.client, task.job, task.size)
	if err != nil || len(missing) == 0 {
		return
	}
	mu := uploader.NewMastersUploader()
	results := mu.UploadTo(task.path, missing)
	for _, r := range results {
		status := masterRepairStatus(r.Error)
		errMsg := ""
		if r.Error != nil {
			errMsg = r.Error.Error()
			task.warnf("repair: [%s] %s failed: %s", r.Host, task.job.Filename, errMsg)
		} else {
			task.logf("repair: [%s] %s backfilled — %s", r.Host, task.job.Filename, r.DownloadLink)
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
}
