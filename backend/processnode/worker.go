package processnode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/teacat/chaturbate-dvr/channel"
	"github.com/teacat/chaturbate-dvr/config"
	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/server"
	"github.com/teacat/chaturbate-dvr/uploader"
)

// Logger is the small logging surface the processing node uses.
type Logger interface {
	Info(format string, a ...any)
	Warn(format string, a ...any)
	Error(format string, a ...any)
}

type stdLogger struct{}

func (stdLogger) Info(f string, a ...any)  { log.Printf("INFO "+f, a...) }
func (stdLogger) Warn(f string, a ...any)  { log.Printf("WARN "+f, a...) }
func (stdLogger) Error(f string, a ...any) { log.Printf("ERROR "+f, a...) }

// Config controls the dedicated processing node worker.
type Config struct {
	NodeID       string
	WorkDir      string
	PollInterval time.Duration
	MaxAttempts  int
	RetryBackoff time.Duration
	// Workers is how many queued recordings are processed concurrently. Each
	// job downloads its own master copy and uploads to all playback hosts;
	// the uploader's host semaphores keep per-host concurrency bounded.
	Workers int
	// JobTimeout caps a single job (download + ffmpeg + thumbnails + uploads)
	// so one wedged transfer cannot occupy a worker forever.
	JobTimeout time.Duration
	// MinFreeGB pauses claiming when the work volume has less free space.
	MinFreeGB int
	// CompressMode controls the video pipeline: "auto" (default) transcodes
	// only when the source is not web-ready H.264/AAC or is above the bitrate
	// cap, "always" forces the x264 CRF transcode, "off" only stream-copies.
	CompressMode   string
	Compress       bool // legacy alias: true → always
	CRF            int
	Preset         string
	MaxHeight      int // 0 = keep source resolution (no downscale)
	MaxBitrateKbps int // 0 = no bitrate cap (quality-preserving)
	AudioBitrate   string
	Loudnorm       bool
	// TranscodeConcurrency caps how many workers may run a full x264 transcode
	// at once (default 1: one encode uses all 4 runner cores).
	TranscodeConcurrency int
	// CacheKeepGB bounds the retained raw-master cache (resume + same-hash
	// dedup). Partial .part files are kept for resume regardless.
	CacheKeepGB int
	// RecoverAfter is how long an exhausted (failed x MaxAttempts) job must
	// sit before the maintenance loop re-opens it (unless permanently dead).
	RecoverAfter time.Duration
	// BacklogAlert sends PROCESSOR_ALERT_WEBHOOK when pending jobs exceed it.
	BacklogAlert int
	AlertWebhook string
	// MaintenanceLeader controls whether this node runs the periodic queue
	// maintenance loop (re-opening exhausted jobs and backlog alerts). Defaults
	// to true for single-node mode; in multi-node/matrix mode only shard #1
	// should enable it to avoid duplicate alerts and redundant sweeps.
	MaintenanceLeader bool
	Logger            Logger
}

// DefaultConfig returns the processing-node defaults.
func DefaultConfig() Config {
	return Config{
		NodeID:               "node-6",
		WorkDir:              "D:\\videos",
		PollInterval:         20 * time.Second,
		MaxAttempts:          5,
		RetryBackoff:         10 * time.Minute,
		Workers:              3,
		JobTimeout:           60 * time.Minute,
		MinFreeGB:            20,
		CompressMode:         "auto",
		CRF:                  18,
		Preset:               "faster",
		MaxHeight:            0,
		AudioBitrate:         "192k",
		CacheKeepGB:          15,
		RecoverAfter:         time.Hour,
		BacklogAlert:         25,
		TranscodeConcurrency: 1,
		MaintenanceLeader:    true,
		Logger:               stdLogger{},
	}
}

func (c *Config) ensureDirs() error {
	if err := os.MkdirAll(c.WorkDir, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(c.scratchDir(), 0o755); err != nil {
		return err
	}
	return os.MkdirAll(c.cacheDir(), 0o755)
}

func (c *Config) scratchDir() string { return filepath.Join(c.WorkDir, "scratch") }
func (c *Config) cacheDir() string   { return filepath.Join(c.WorkDir, "cache") }

// activeJobCount is reported in the node heartbeat as current_load.
var activeJobCount atomic.Int32

// uploadgQuotaStateRepublished is the unix second of the last throttled
// republish, so keeping the fleet state fresh costs one write per minute.
var uploadgQuotaStateRepublished atomic.Int64

// republishUploadgQuotaState re-asserts the armed state at most once a minute.
func republishUploadgQuotaState(until time.Time) {
	if until.IsZero() {
		return
	}
	now := time.Now().Unix()
	if last := uploadgQuotaStateRepublished.Load(); now-last < 60 {
		return
	}
	uploadgQuotaStateRepublished.Store(now)
	if perr := server.PublishUploadgDownloadQuotaState(until, "pat_download_limit_exceeded"); perr == nil {
		uploadgQuotaStatePublished.Store(true)
	}
}

// uploadgQuotaStatePublished is set when this session published an Uploadg
// download-quota outage to the fleet state, so the "quota is over" write only
// happens once instead of on every completed job.
var uploadgQuotaStatePublished atomic.Bool

// Run is the processing node main loop. It never records and holds no
// channel: it heartbeats as a role='processor' node, claims queued jobs from
// processing_queue, downloads the master copy, processes and uploads it.
func Run(ctx context.Context, cfg Config) error {
	if cfg.Logger == nil {
		cfg.Logger = stdLogger{}
	}
	if cfg.Workers <= 0 {
		cfg.Workers = 1
	}
	if cfg.JobTimeout <= 0 {
		cfg.JobTimeout = 60 * time.Minute
	}
	if err := cfg.ensureDirs(); err != nil {
		return fmt.Errorf("processor work dir: %w", err)
	}
	client := server.GetDBClient()
	if client == nil {
		return fmt.Errorf("processor: Supabase not configured")
	}

	// Re-open ONLY rows left in status='processing' by THIS nodeID so a
	// restarting matrix shard never steals active jobs from sibling nodes.
	// Orphaned rows from dead nodes are recovered by the stale-claim timeout.
	if err := client.RequeueProcessingJobs(cfg.NodeID); err != nil {
		cfg.Logger.Warn("[%s] boot requeue of processing rows: %v", cfg.NodeID, err)
	}
	pruneCache(&cfg)
	if cfg.MaintenanceLeader {
		if n, rerr := client.RequeueExhaustedProcessingJobs(cfg.MaxAttempts, cfg.RecoverAfter); rerr != nil {
			cfg.Logger.Warn("[%s] boot requeue of exhausted jobs: %v", cfg.NodeID, rerr)
		} else if n > 0 {
			cfg.Logger.Info("[%s] re-opened %d failed job(s) that exhausted their retries", cfg.NodeID, n)
		}
	}

	go heartbeatLoop(ctx, client, &cfg)
	if cfg.MaintenanceLeader {
		go maintenanceLoop(ctx, client, &cfg)
	} else {
		cfg.Logger.Info("[%s] maintenance loop disabled (non-leader shard)", cfg.NodeID)
	}

	LogStartupBanner(&cfg)
	cfg.Logger.Info("[%s] processing node online — %d worker(s), poll %s, job timeout %s",
		cfg.NodeID, cfg.Workers, cfg.PollInterval, cfg.JobTimeout)

	var wg sync.WaitGroup
	for i := 0; i < cfg.Workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			workerLoop(ctx, client, &cfg, idx)
		}(i)
	}
	waitWorkersWithGrace(ctx, &wg, cfg.Logger, cfg.NodeID)
	cfg.Logger.Info("[%s] processing node stopped", cfg.NodeID)
	return nil
}

// shutdownGrace bounds how long Run waits for in-flight workers to exit after
// the session context is cancelled. Prevents a wedged non-context-aware upload
// from holding the runner until GitHub Actions hard-cancels the job at 350m.
var shutdownGrace = 3 * time.Minute

func waitWorkersWithGrace(ctx context.Context, wg *sync.WaitGroup, logger Logger, nodeID string) bool {
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return true
	case <-ctx.Done():
		t := time.NewTimer(shutdownGrace)
		defer t.Stop()
		select {
		case <-done:
			return true
		case <-t.C:
			if logger != nil {
				logger.Warn("[%s] shutdown grace (%s) expired with worker(s) still in flight — exiting cleanly", nodeID, shutdownGrace)
			}
			return false
		}
	}
}

// Readable-master candidate cache: during an Uploadg download-quota outage
// every worker polls for queue rows whose master lives on a readable host.
// Building that list scans pending queue pages + master journal batches, so
// share one cached result across the node's workers instead of repeating the
// scan on every 20-second poll.
const (
	readableCandidatesTTL      = 45 * time.Second
	readableCandidatesEmptyTTL = 10 * time.Second
)

var readableCandidatesCache struct {
	mu    sync.Mutex
	at    time.Time
	names []string
}

func cachedReadableMasterFilenames(client *database.Client) ([]string, error) {
	readableCandidatesCache.mu.Lock()
	defer readableCandidatesCache.mu.Unlock()
	ttl := readableCandidatesTTL
	if len(readableCandidatesCache.names) == 0 {
		ttl = readableCandidatesEmptyTTL
	}
	if !readableCandidatesCache.at.IsZero() && time.Since(readableCandidatesCache.at) < ttl {
		return append([]string(nil), readableCandidatesCache.names...), nil
	}
	names, err := client.ReadableMasterFilenames(50)
	if err != nil {
		return nil, err
	}
	readableCandidatesCache.at = time.Now()
	readableCandidatesCache.names = append([]string(nil), names...)
	return append([]string(nil), names...), nil
}

var mewpocketPriorityCache struct {
	mu          sync.Mutex
	at          time.Time
	lastRequeue time.Time
	names       []string
}

const mewpocketAutoRequeueInterval = 15 * time.Minute

func maybeAutoRequeueMewPocketFailures(client *database.Client, cfg *Config, idx int) {
	if idx != 0 || strings.TrimSpace(os.Getenv("MEWPOCKET_AUTO_REQUEUE")) == "0" {
		return
	}
	mewpocketPriorityCache.mu.Lock()
	if !mewpocketPriorityCache.lastRequeue.IsZero() && time.Since(mewpocketPriorityCache.lastRequeue) < mewpocketAutoRequeueInterval {
		mewpocketPriorityCache.mu.Unlock()
		return
	}
	mewpocketPriorityCache.lastRequeue = time.Now()
	mewpocketPriorityCache.mu.Unlock()

	n, err := client.RequeueTransientMewPocketFailures(mewpocketAutoRequeueInterval, 200)
	if err != nil {
		cfg.Logger.Warn("[%s/w%d] auto-requeue transient MewPocket failures: %v", cfg.NodeID, idx, err)
		return
	}
	if n > 0 {
		cfg.Logger.Info("[%s/w%d] auto-requeued %d transient MewPocket HTTP 5xx failure(s) back to pending", cfg.NodeID, idx, n)
		mewpocketPriorityCache.mu.Lock()
		mewpocketPriorityCache.at = time.Time{} // refresh priority cache immediately
		mewpocketPriorityCache.mu.Unlock()
	}
}

func cachedMewPocketPendingFilenames(client *database.Client) ([]string, error) {
	mewpocketPriorityCache.mu.Lock()
	defer mewpocketPriorityCache.mu.Unlock()
	ttl := readableCandidatesTTL
	if len(mewpocketPriorityCache.names) == 0 {
		ttl = readableCandidatesEmptyTTL
	}
	if !mewpocketPriorityCache.at.IsZero() && time.Since(mewpocketPriorityCache.at) < ttl {
		return append([]string(nil), mewpocketPriorityCache.names...), nil
	}
	names, err := client.MewPocketPendingFilenames(100)
	if err != nil {
		return nil, err
	}
	mewpocketPriorityCache.at = time.Now()
	mewpocketPriorityCache.names = append([]string(nil), names...)
	return append([]string(nil), names...), nil
}

func evictMewPocketPriorityCache(name string) {
	mewpocketPriorityCache.mu.Lock()
	defer mewpocketPriorityCache.mu.Unlock()
	if len(mewpocketPriorityCache.names) == 0 {
		return
	}
	filtered := mewpocketPriorityCache.names[:0]
	for _, n := range mewpocketPriorityCache.names {
		if n != name {
			filtered = append(filtered, n)
		}
	}
	mewpocketPriorityCache.names = filtered
}

func claimMewPocketPriorityJob(client *database.Client, cfg *Config, idx int) *database.ProcessingJob {
	if strings.TrimSpace(os.Getenv("MEWPOCKET_PRIORITY")) == "0" {
		return nil
	}
	names, err := cachedMewPocketPendingFilenames(client)
	if err != nil {
		cfg.Logger.Warn("[%s/w%d] mewpocket priority scan: %v", cfg.NodeID, idx, err)
		return nil
	}
	if len(names) == 0 {
		maybeAutoRequeueMewPocketFailures(client, cfg, idx)
		return nil
	}
	start := (idx*7 + int(time.Now().UnixNano()&0xff)) % len(names)
	for i := 0; i < len(names); i++ {
		name := names[(start+i)%len(names)]
		cand, cErr := client.ClaimProcessingJobByName(cfg.NodeID, name)
		if cErr != nil {
			cfg.Logger.Warn("[%s/w%d] claim mewpocket priority %s: %v", cfg.NodeID, idx, name, cErr)
			return nil
		}
		evictMewPocketPriorityCache(name)
		if cand != nil {
			cfg.Logger.Info("[%s/w%d] claiming MewPocket priority job: %s", cfg.NodeID, idx, name)
			return cand
		}
	}
	return nil
}

// workerLoop claims and processes jobs until the session context ends.
func workerLoop(ctx context.Context, client *database.Client, cfg *Config, idx int) {
	// quotaLoggedUntil dedupes the outage warning: it was emitted every poll
	// (~31s) for the whole 30-minute outage window, flooding the node log ring.
	var quotaLoggedUntil time.Time
	for {
		if ctx.Err() != nil {
			return
		}
		// Disk guard: never start a multi-GB download when the work volume is
		// nearly full. Sleep and re-check instead of claiming (and failing) a
		// job that cannot fit.
		if cfg.MinFreeGB > 0 {
			if free, ferr := freeDiskBytes(cfg.WorkDir); ferr == nil && free < uint64(cfg.MinFreeGB)<<30 {
				if freed := evictInactiveCache(cfg); freed > 0 {
					cfg.Logger.Info("[%s/w%d] low disk space on %s: evicted %.2f GB of inactive cache",
						cfg.NodeID, idx, cfg.WorkDir, float64(freed)/(1<<30))
					if free2, ferr2 := freeDiskBytes(cfg.WorkDir); ferr2 == nil {
						free = free2
					}
				}
				if free < uint64(cfg.MinFreeGB)<<30 {
					cfg.Logger.Warn("[%s/w%d] low disk space on %s: %.1f GB free (< %d GB) — pausing claims",
						cfg.NodeID, idx, cfg.WorkDir, float64(free)/(1<<30), cfg.MinFreeGB)
					if !sleepCtx(ctx, 2*time.Minute) {
						return
					}
					continue
				}
			}
		}
		// Uploadg daily download-quota breaker. Old behaviour paused ALL claims
		// while the outage was armed, which also froze the recordings archived on
		// a healthy host (MewPocket) — the queue then looked dead even though
		// work was available. Instead: keep claiming, newest first (the fresh
		// recordings are the ones with a usable master), and skip a job whose
		// masters are all on the blocked host without touching its retry budget.
		quotaOutage := false
		quotaUntil := time.Time{}
		if until, active := uploadgQuotaOutageActive(); active {
			quotaOutage = true
			quotaUntil = until
			// Log once per outage window (the breaker re-arms with a new
			// timestamp after each 30-min probe), not on every poll.
			if idx == 0 && !until.Equal(quotaLoggedUntil) {
				quotaLoggedUntil = until
				cfg.Logger.Warn("[%s/w%d] uploadg download quota outage until %s — preferring recordings archived on a readable host",
					cfg.NodeID, idx, until.Format(time.RFC3339))
			}
		}
		// During the outage, queue order is meaningless: hundreds of rows are
		// Uploadg-only and unreadable, while a few have a master on the healthy
		// tier. Claim ONLY those readable candidates by name — never fall through
		// to the newest-first claim, which just grabs an Uploadg-only row and
		// releases it again every poll (the 31s claim/release churn + WARN spam
		// observed live on node-6b during the 13:44–14:14Z outage).
		var job *database.ProcessingJob
		// Always prioritize pending MewPocket videos first so limited MewPocket
		// storage is processed, fanned out, and freed ahead of the backlog.
		job = claimMewPocketPriorityJob(client, cfg, idx)
		if job != nil {
			// Claimed a MewPocket priority job above — skip normal claim.
		} else if quotaOutage {
			if names, nErr := cachedReadableMasterFilenames(client); nErr == nil && len(names) > 0 {
				// Offset start position across workers/nodes so sibling shards
				// do not all race on row 0 in lockstep.
				start := (idx*7 + int(time.Now().UnixNano()&0xff)) % len(names)
				for i := 0; i < len(names); i++ {
					name := names[(start+i)%len(names)]
					cand, cErr := client.ClaimProcessingJobByName(cfg.NodeID, name)
					if cErr != nil {
						cfg.Logger.Warn("[%s/w%d] claim readable %s: %v", cfg.NodeID, idx, name, cErr)
						break
					}
					if cand != nil {
						job = cand
						break
					}
				}
			}
			if job == nil {
				// No readable pending master available right now; idle until the
				// next tick (or until the breaker lapses and the probe runs).
				if !sleepCtx(ctx, cfg.PollInterval) {
					return
				}
				continue
			}
		} else {
			// FRESH-FIRST: only worker 0 drains the backlog oldest-first; every
			// other worker takes the NEWEST pending recording. FIFO on a 1,225-row
			// backlog published 2-day-old recordings while today's sat at the tail
			// — the site showed "last upload 6 h ago" (2026-12-20 04:00Z) even
			// though the processor was busy the whole time.
			newestFirst := idx > 0
			var err error
			job, err = client.ClaimNextProcessingJob(cfg.NodeID, cfg.MaxAttempts, cfg.RetryBackoff, newestFirst)
			if err != nil {
				cfg.Logger.Warn("[%s/w%d] claim job: %v", cfg.NodeID, idx, err)
				if !sleepCtx(ctx, cfg.PollInterval) {
					return
				}
				continue
			}
			if job == nil {
				if !sleepCtx(ctx, cfg.PollInterval) {
					return
				}
				continue
			}
		}

		// A job whose only master is on the quota-blocked host cannot progress:
		// hand it straight back (retry budget untouched) and look at the next row
		// instead of burning a download attempt on it.
		if quotaOutage {
			// Keep the fleet-wide state honest for the whole armed window. The
			// recorders read it to decide whether to archive to Uploadg or to the
			// fallback tier; it was cleared by a MewPocket download on
			// 2026-12-19 and the recorders went back to Uploadg-only archives
			// while its reads were still blocked.
			republishUploadgQuotaState(quotaUntil)
			if masters, mErr := client.GetMasterJournalLinks(job.Filename); mErr == nil {
				if len(masters) == 0 && job.FileHash != "" {
					if byHash, hErr := client.GetMasterJournalLinksByHash(job.FileHash); hErr == nil {
						masters = byHash
					}
				}
				if len(masters) > 0 && mastersAllOnUploadg(masters) {
					if rErr := client.ReleaseProcessingJob(job.ID, cfg.NodeID, job.Attempts-1); rErr != nil {
						cfg.Logger.Warn("[%s/w%d] release uploadg-blocked %s: %v", cfg.NodeID, idx, job.Filename, rErr)
					}
					// Park briefly: the newest row is still the blocked one, so a
					// tight loop would only hammer the queue. 30 s is short enough
					// that a fresh recording is picked up almost immediately.
					if !sleepCtx(ctx, 30*time.Second) {
						return
					}
					continue
				}
			}
		}

		cfg.Logger.Info("[%s/w%d] claimed job %s (attempt %d/%d)", cfg.NodeID, idx, job.Filename, job.Attempts, cfg.MaxAttempts)
		activeJobCount.Add(1)
		jobTimeout := effectiveJobTimeout(cfg, job)
		jobCtx, cancel := context.WithTimeout(ctx, jobTimeout)
		jobErr := func() (err error) {
			defer func() {
				if r := recover(); r != nil {
					err = fmt.Errorf("panic: %v", r)
				}
			}()
			return processJob(jobCtx, client, cfg, job)
		}()
		cancel()
		activeJobCount.Add(-1)

		// Clean the scratch area on both outcomes.
		os.RemoveAll(filepath.Join(cfg.scratchDir(), job.ID))

		if jobErr != nil {
			if ctx.Err() != nil {
				// Session is ending — release the claim WITHOUT counting the
				// attempt as failed; the next session picks it up immediately.
				cfg.Logger.Info("[%s/w%d] session ending mid-job for %s — releasing to the queue", cfg.NodeID, idx, job.Filename)
				if rerr := client.ReleaseProcessingJob(job.ID, cfg.NodeID, job.Attempts-1); rerr != nil {
					cfg.Logger.Warn("[%s/w%d] release job %s: %v", cfg.NodeID, idx, job.Filename, rerr)
				}
				return
			}
			if isTranscodeSlotBusyError(jobErr) {
				// Slot contention is not the job's fault: release WITHOUT counting
				// the attempt and park briefly so another job can take the slot
				// instead of this worker burning its 5-attempt budget.
				cfg.Logger.Warn("[%s/w%d] %s: %v — releasing with attempts preserved", cfg.NodeID, idx, job.Filename, jobErr)
				if rerr := client.ReleaseProcessingJob(job.ID, cfg.NodeID, job.Attempts-1); rerr != nil {
					cfg.Logger.Warn("[%s/w%d] release slot-busy %s: %v", cfg.NodeID, idx, job.Filename, rerr)
				}
				if !sleepCtx(ctx, 20*time.Second) {
					return
				}
				continue
			}
			if isUploadgOwnerQuotaError(jobErr) {
				cfg.Logger.Warn("[%s/w%d] %s: %s — deferring this job (owner Uploadg account quota cooling; other accounts stay usable)", cfg.NodeID, idx, job.Filename, jobErr)
				if ferr := client.DeferProcessingJob(job.ID, jobErr.Error(), cfg.MaxAttempts); ferr != nil {
					cfg.Logger.Warn("[%s/w%d] could not defer %s: %v", cfg.NodeID, idx, job.Filename, ferr)
				}
				continue
			}
			if isUploadgQuotaError(jobErr) {
				// Daily quota outage — release WITHOUT counting the attempt so
				// every queued job keeps its full retry budget for when the
				// provider resets, arm the breaker, and alert the operator once.
				until := noteUploadgQuotaOutage()
				cfg.Logger.Error("[%s/w%d] uploadg download quota exhausted — releasing %s with attempts preserved (claims pause until %s)",
					cfg.NodeID, idx, job.Filename, until.Format(time.RFC3339))
				noteUploadgQuotaAlert(cfg)
				// Tell the recorder fleet: masters archived to Uploadg during
				// this window are unreadable, so they must archive to MewPocket
				// instead. One copy either way — never two.
				if perr := server.PublishUploadgDownloadQuotaState(until, "pat_download_limit_exceeded"); perr != nil {
					cfg.Logger.Warn("[%s] could not publish the quota state: %v", cfg.NodeID, perr)
				} else {
					uploadgQuotaStatePublished.Store(true)
				}
				if rerr := client.ReleaseProcessingJob(job.ID, cfg.NodeID, job.Attempts-1); rerr != nil {
					cfg.Logger.Warn("[%s/w%d] release job %s: %v", cfg.NodeID, idx, job.Filename, rerr)
				}
				continue
			}
			cfg.Logger.Error("[%s/w%d] job %s failed (attempt %d/%d): %v", cfg.NodeID, idx, job.Filename, job.Attempts, cfg.MaxAttempts, jobErr)
			if ferr := client.FailProcessingJob(job.ID, jobErr.Error()); ferr != nil {
				cfg.Logger.Warn("[%s/w%d] could not record failure for %s: %v", cfg.NodeID, idx, job.Filename, ferr)
			}
			continue
		}
		if cerr := client.CompleteProcessingJob(job.ID); cerr != nil {
			cfg.Logger.Error("[%s/w%d] could not mark %s done: %v", cfg.NodeID, idx, job.Filename, cerr)
		} else {
			cfg.Logger.Info("[%s/w%d] job %s done", cfg.NodeID, idx, job.Filename)
		}
	}
}

// effectiveJobTimeout returns the per-job deadline. Short jobs keep the
// configured base (default 60m); long recordings get extra headroom because a
// 1h+ source can legitimately need >60m to download, wait for the shared
// transcode slot, encode, and upload. Bounded at 150m.
func effectiveJobTimeout(cfg *Config, job *database.ProcessingJob) time.Duration {
	base := cfg.JobTimeout
	if base <= 0 {
		base = 60 * time.Minute
	}
	if job == nil || job.Duration <= 0 {
		return base
	}
	need := time.Duration(job.Duration*float64(time.Second)*1.6) + 20*time.Minute
	if need <= base {
		return base
	}
	if need > 150*time.Minute {
		return 150 * time.Minute
	}
	return need
}

// isTranscodeSlotBusyError reports whether a job failed only because the shared
// transcode concurrency slot was busy. Contention is not a job failure: the
// worker releases the claim without consuming an attempt.
func isTranscodeSlotBusyError(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(strings.ToLower(err.Error()), "transcode slot busy")
}

func heartbeatLoop(ctx context.Context, client *database.Client, cfg *Config) {
	host, _ := os.Hostname()
	registered := false
	for {
		if !registered {
			// Register (or refresh) the node row with role='processor' so the
			// assignment controller never treats this node as a recorder.
			// NOTE: status='draining' on purpose — the DB fair-share claim
			// functions treat status='online' nodes as channel-eligible, and a
			// processor must never receive channel assignments. The controller
			// already skips role='processor' nodes, and draining keeps the
			// DB claim/redirect trigger from ever picking a processor.
			row := &database.Node{
				NodeID:          cfg.NodeID,
				Hostname:        host,
				InstanceLabel:   os.Getenv("INSTANCE_LABEL"),
				SoftwareVersion: "processor",
				Status:          "draining",
				CurrentLoad:     0,
				Role:            "processor",
			}
			if err := client.UpsertNode(row); err != nil {
				cfg.Logger.Warn("[%s] register (will retry): %v", cfg.NodeID, err)
			} else {
				registered = true
			}
		}
		// HeartbeatNode writes last_heartbeat=now(); UpsertNode alone does not
		// (its JSON omits the empty timestamp), which left the row stale.
		if registered {
			if err := client.HeartbeatNode(cfg.NodeID, int(activeJobCount.Load())); err != nil {
				cfg.Logger.Warn("[%s] heartbeat: %v", cfg.NodeID, err)
			}
		}
		if !sleepCtx(ctx, time.Minute) {
			return
		}
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// processJob runs one recording through: (cache/resume) download from master
// archive → ffmpeg process → thumbnails + playback uploads in parallel → save
// links + metadata.
func processJob(ctx context.Context, client *database.Client, cfg *Config, job *database.ProcessingJob) error {
	logf := cfg.Logger.Info
	warnf := cfg.Logger.Warn
	// Mirror highlight/clip lines into channel_logs so they are visible in the
	// live channel log views (processor stdout was previously invisible there).
	persistLog := func(level string, format string, args ...any) {
		if client == nil {
			return
		}
		_ = client.SaveLogBestEffort(&database.ChannelLog{
			Username:   job.Username,
			LogLevel:   level,
			Message:    fmt.Sprintf(format, args...),
			InstanceID: cfg.NodeID,
		})
	}
	hlLogf := func(format string, args ...any) {
		logf(format, args...)
		if strings.HasPrefix(format, "highlights:") || strings.HasPrefix(format, "clips:") {
			persistLog("info", format, args...)
		}
	}
	hlWarnf := func(format string, args ...any) {
		warnf(format, args...)
		if strings.HasPrefix(format, "highlights:") || strings.HasPrefix(format, "clips:") {
			persistLog("warn", format, args...)
		}
	}
	jobStart := time.Now()

	filename := job.Filename
	workDir := filepath.Join(cfg.scratchDir(), job.ID)
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return fmt.Errorf("mkdir scratch: %w", err)
	}
	if err := os.MkdirAll(cfg.cacheDir(), 0o755); err != nil {
		return fmt.Errorf("mkdir cache: %w", err)
	}

	// ── 1. master copies from the journal ───────────────────────────────
	entries, err := client.GetMasterJournalEntries(filename)
	if err != nil {
		return fmt.Errorf("master copies: %w", err)
	}
	if len(entries) == 0 && job.FileHash != "" {
		// Renamed/deduped files (e.g. "name (1).mp4") still share the same
		// file_hash as the original upload_journal row.
		if byHash, hErr := client.GetMasterJournalEntriesByHash(job.FileHash); hErr == nil && len(byHash) > 0 {
			entries = byHash
			logf("processing: %s matched %d master copy(ies) by file_hash %s", filename, len(entries), shortHash(job.FileHash))
		}
	}
	if len(entries) == 0 {
		return fmt.Errorf("no successful master-archive link in the journal for %s", filename)
	}
	copies := make(map[string]MasterCopy, len(entries))
	for _, e := range entries {
		if e.Link == "" {
			continue
		}
		copies[e.Host] = MasterCopy{Host: e.Host, Link: e.Link, AccountKey: e.AccountKey}
	}
	if len(copies) == 0 {
		return fmt.Errorf("no successful master-archive link in the journal for %s", filename)
	}
	logf("processing: %s has %d master copy(ies) available: %s", filename, len(copies), strings.Join(masterCopyHosts(copies), ","))

	// ── 2. metadata row (written by the recording node at enqueue) ──────
	// Checked BEFORE downloading so a missing row fails fast without pulling
	// a multi-GB master copy.
	rec, err := client.GetRecording(filename)
	if err != nil || rec == nil {
		return fmt.Errorf("recording row missing for %s: %v", filename, err)
	}
	username := rec.Username
	if username == "" {
		username = job.Username
	}

	// ── 2b. Fast path: the fan-out already landed in an earlier attempt ──
	// A retry used to re-download the whole master only to rediscover that every
	// playback host already holds a link (the journal records each success).
	// With the Uploadg daily DOWNLOAD quota in play those pointless re-downloads
	// are what starved the queue on 2026-12-18: 500+ recordings sat unpublished
	// while their links were already journaled, and each retry spent gigabytes
	// of the quota to learn nothing. If the journal already covers the fan-out,
	// publish from it — no download, no ffmpeg, no uploads.
	if jLinks, jEmbed, ok := journalFanout(job.FileHash); ok {
		dur := rec.Duration
		fileSize := rec.Filesize
		logf("processing: %s fan-out already complete in the journal (%d hosts) — publishing without re-downloading the master", filename, len(jLinks))
		if err := persistRecording(username, filename, rec, fileSize, dur, jEmbed, jLinks,
			channel.ThumbnailResult{}, job.FileHash); err != nil {
			return err
		}
		logf("processing: %s published from journal (%d hosts, no master download)", filename, len(jLinks))
		if job.FileHash != "" {
			if rerr := client.RecordMasterDownload(job.FileHash, "journal", "", "", fileSize); rerr != nil {
				warnf("processing: could not clear master outstanding reserve for %s: %v", filename, rerr)
			}
		}
		// Promote from the persisted master cache if it survived the last run.
		cached := cacheFilePath(cfg, job)
		if st, serr := os.Stat(cached); serr != nil || st.Size() == 0 {
			cached = ""
		}
		if cached != "" {
			scheduleMasterRepair(client, job, cached, rec.Filesize, logf, warnf)
		}
		cleanupMewPocketMaster(job, cached, logf, warnf)
		cleanupGoFileMaster(job, cached, logf, warnf)
		cleanupAnonDropMaster(job, cached, logf, warnf)
		cleanupYukisboxMaster(job, cached, logf, warnf)
		return nil
	}

	// ── 3. download the master copy (cached/resumable) ──────────────────
	fileHash := job.FileHash
	cachePath := cacheFilePath(cfg, job)
	// Protect this cache file from pruneCache while it is being downloaded,
	// remuxed, thumbnailed or uploaded. Without this, a finishing job's prune
	// could delete an older-mtime cache file that another worker is still
	// reading, making ffmpeg fail mid-remux/seek (exit 255) on an in-use master.
	acquireActiveCache(cachePath)
	defer releaseActiveCache(cachePath)
	rawPath := cachePath
	var downloadDur time.Duration
	if st, serr := os.Stat(cachePath); serr == nil && st.Size() > 0 {
		if verr := verifyDownloadedFile(cachePath, fileHash); verr == nil {
			logf("processing: %s using cached master (%d bytes, download skipped)", filename, st.Size())
		} else {
			warnf("processing: cached master for %s is invalid (%v) — re-downloading", filename, verr)
			os.Remove(cachePath)
			os.Remove(cachePath + ".part")
		}
	}
	masterCopy := MasterCopy{}
	if st, serr := os.Stat(cachePath); serr != nil || st.Size() == 0 {
		dlStart := time.Now()
		var dlErr error
		masterCopy, dlErr = DownloadMasterCopies(ctx, copies, cachePath, filename, fileHash, logf)
		if dlErr != nil {
			return fmt.Errorf("download master: %w", dlErr)
		}
		downloadDur = time.Since(dlStart)
		logf("processing: %s master served by %s", filename, masterCopy.Host)
	}
	masterHost := masterCopy.Host
	// A completed cache file and any leftover .part are the same content; drop
	// the part once the master is verified.
	os.Remove(cachePath + ".part")
	st0, err := os.Stat(cachePath)
	if err != nil {
		return fmt.Errorf("master file missing after download: %w", err)
	}
	logf("processing: %s master ready (%d bytes) in %s", filename, st0.Size(), downloadDur.Round(time.Millisecond))
	if masterHost == "" && fileHash != "" {
		// Cached-master retry skips DownloadMasterCopies; still clear the
		// journal's outstanding-unread reserve so quota accounting cannot leak.
		if rerr := client.RecordMasterDownload(fileHash, "cache", "", "", st0.Size()); rerr != nil {
			warnf("processing: could not clear master outstanding reserve for %s: %v", filename, rerr)
		}
	}
	// Only a successful UPLOADG read proves the Uploadg quota outage is over —
	// a MewPocket read says nothing about it. Clearing the fleet state on a
	// MewPocket download made the recorders go back to Uploadg-only archives
	// while the quota was still dead (found live 2026-12-19 09:46Z: state said
	// "clear" while the quota was still armed locally).
	if masterHost == "Uploadg" {
		clearUploadgQuotaOutage()
		if uploadgQuotaStatePublished.CompareAndSwap(true, false) {
			if cerr := server.ClearUploadgDownloadQuotaState(); cerr != nil {
				warnf("processing: could not clear the Uploadg quota state: %v", cerr)
			}
		}
	}

	// Record the successful download against the owning account ledger. This
	// marks the journal row downloaded (so it no longer counts as outstanding)
	// and keeps per-account daily download usage accurate for future uploads.
	if masterHost != "" && fileHash != "" {
		provider := masterQuotaProviderForHost(masterHost)
		if rerr := client.RecordMasterDownload(fileHash, provider, masterHost, masterCopy.AccountKey, st0.Size()); rerr != nil {
			warnf("processing: could not record master download usage for %s/%s: %v", masterHost, filename, rerr)
		}
	}

	// ── 4. ffmpeg process (faststart MP4 remux, optional CRF transcode) ──
	procDir := filepath.Join(workDir, "processed")
	if err := os.MkdirAll(procDir, 0o755); err != nil {
		return fmt.Errorf("mkdir processed: %w", err)
	}
	processedPath := filepath.Join(procDir, normalizeOutputName(filename))
	remuxStart := time.Now()
	prepPath, prepErr := prepareVideo(ctx, rawPath, processedPath, rec.Duration, cfg, logf, warnf)
	if prepErr != nil {
		if processedPath != rawPath {
			os.Remove(processedPath)
		}
		return fmt.Errorf("video processing failed for %s: %w", filename, prepErr)
	}
	if prepPath != "" {
		processedPath = prepPath
	}
	remuxDur := time.Since(remuxStart)

	st, err := os.Stat(processedPath)
	if err != nil {
		return fmt.Errorf("processed file missing: %w", err)
	}
	fileSize := st.Size()
	dur := rec.Duration
	if d, derr := channel.VideoDurationSeconds(processedPath); derr == nil && d > 0 {
		dur = d
	}
	logf("processing: %s processed (%d bytes, %.0fs)", filename, fileSize, dur)

	// ── 4b. Best-effort 15s performer highlight clip (non-fatal, 90s cap) ──
	maybeGeneratePerformerHighlight(ctx, client, job, rec.ID, processedPath, dur, parseRecordingTimestamp(rec.Timestamp), rec.ThumbnailURL, hlLogf, hlWarnf)

	// ── 5+6. thumbnails / sprite / preview in parallel with playback uploads ──
	// Thumbnail generation uploads 3 assets to several image hosts; running it
	// concurrently with the video uploads cuts per-job wall time noticeably.
	type thumbOut struct {
		th  channel.ThumbnailResult
		dur time.Duration
	}
	thumbCh := make(chan thumbOut, 1)
	go func() {
		t0 := time.Now()
		th := channel.GenerateThumbnailForFile(processedPath)
		if th.ThumbURL != "" {
			if err := server.SavePreviewLinks(filename, th.ThumbURL, th.SpriteURL, th.PreviewURL,
				th.ThumbMirrors, th.SpriteMirrors, th.PreviewMirrors); err != nil {
				warnf("processing: could not save preview links eagerly for %s: %v", filename, err)
			}
		}
		thumbCh <- thumbOut{th: th, dur: time.Since(t0)}
	}()

	uploadStart := time.Now()
	links2, embedURL, uploadErr := uploadToPlaybackHosts(filename, processedPath, fileHash, fileSize, cfg)
	uploadDur := time.Since(uploadStart)
	tout := <-thumbCh
	th := tout.th
	// A thumbnail/sprite/preview miss is COSMETIC: the expensive part (the
	// playback fan-out) has already succeeded and written its journal rows, and
	// the presentation assets are backfilled later by the fleet thumbnail
	// warmer / channel/asset_late.go. Returning an error here threw away every
	// finished upload and made the next attempt re-download the whole master —
	// exactly the failure class that stalled the fleet on 2026-12-18 (55 of 55
	// job failures were "thumbnail generation failed", 0 completions in 5.5 h,
	// all of them AFTER uploading to all 10 playback hosts).
	if th.ThumbURL == "" {
		warnf("processing: no thumbnail for %s — saving the %s links anyway (assets backfill later)", filename, "playback")
	}
	if uploadErr != nil {
		return uploadErr
	}

	// ── 7. persist recording metadata + links + thumbnails ──────────────
	timestamp := rec.Timestamp
	if timestamp == "" {
		timestamp = time.Now().UTC().Format("2006-01-02T15:04:05Z")
	}
	if err := persistRecording(username, filename, rec, fileSize, dur, embedURL, links2, th, job.FileHash); err != nil {
		return err
	}
	// A spotlight saved before the thumbnail existed (or with a failed poster
	// upload) gets the recording's real thumbnail once it has been persisted.
	if strings.TrimSpace(th.ThumbURL) != "" {
		if terr := client.PatchPerformerHighlightThumbIfEmpty(username, th.ThumbURL); terr != nil {
			hlWarnf("highlights: thumb backfill failed for %s: %v", username, terr)
		}
	}
	// Auto-moment clip rows were created during the highlight pass before the
	// playback uploads; queue them now that upload_links are persisted.
	enqueueQueuedRecordingClips(client, rec.ID, hlLogf, hlWarnf)

	// ── 8. metrics + cache retention ────────────────────────────────────
	totalDur := time.Since(jobStart)
	logf("processing-stats: filename=%s hash=%s total_ms=%d download_ms=%d remux_ms=%d thumb_ms=%d upload_ms=%d size_mb=%.1f hosts_ok=%d",
		filename, shortHash(fileHash), totalDur.Milliseconds(), downloadDur.Milliseconds(),
		remuxDur.Milliseconds(), tout.dur.Milliseconds(), uploadDur.Milliseconds(),
		float64(fileSize)/(1<<20), len(links2))
	logf("processing: %s uploaded to %d playback hosts and saved", filename, len(links2))
	// Backfill any primary master copy that was skipped at recording time (e.g.
	// Uploadg upload budget exhausted) while the raw master is still cached.
	scheduleMasterRepair(client, job, rawPath, st0.Size(), logf, warnf)
	// The MewPocket/GoFile copies are transfer buffers: the recording is now on
	// the playback hosts, so free that storage. Pass rawPath so promoting a sole
	// master preserves the untouched original recording in Uploadg.
	cleanupMewPocketMaster(job, rawPath, logf, warnf)
	cleanupGoFileMaster(job, rawPath, logf, warnf)
	cleanupAnonDropMaster(job, rawPath, logf, warnf)
	cleanupYukisboxMaster(job, rawPath, logf, warnf)
	pruneCache(cfg)
	return nil
}

// ── cache / output-name / validation helpers ───────────────────────────────

func shortHash(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}

// cacheFilePath is the persistent raw-master path for a job. Keyed by
// file_hash so a retry/session restart resumes or skips the download, and a
// duplicate recording with the same content hits the cache too.
func cacheFilePath(cfg *Config, job *database.ProcessingJob) string {
	key := strings.ToLower(strings.TrimSpace(job.FileHash))
	if key == "" {
		sum := sha256.Sum256([]byte(job.Filename))
		key = hex.EncodeToString(sum[:16])
	}
	var b strings.Builder
	for _, r := range key {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		b.WriteString("job")
	}
	return filepath.Join(cfg.cacheDir(), b.String()+".mp4")
}

// normalizeOutputName cleans merged-segment names (e.g.
// user_2026-12-16_07-22-55.mp4.merged.mp4 → user_2026-12-16_07-22-55.mp4)
// and forces an .mp4 extension for the processed file.
func normalizeOutputName(name string) string {
	base := filepath.Base(name)
	for {
		low := strings.ToLower(base)
		if strings.HasSuffix(low, ".merged.mp4") {
			base = base[:len(base)-len(".merged.mp4")]
			continue
		}
		if strings.HasSuffix(low, ".merged") {
			base = base[:len(base)-len(".merged")]
			continue
		}
		break
	}
	if strings.ToLower(filepath.Ext(base)) != ".mp4" {
		base = strings.TrimSuffix(base, filepath.Ext(base)) + ".mp4"
	}
	return base
}

// validateMediaDuration checks the file is a readable, non-empty media file
// whose duration agrees with the recorded duration (when both are known).
// Guards against uploading a truncated/corrupt master.
func validateMediaDuration(path string, expected float64) error {
	st, err := os.Stat(path)
	if err != nil {
		return err
	}
	if st.Size() == 0 {
		return fmt.Errorf("media file is empty")
	}
	got, derr := channel.VideoDurationSeconds(path)
	if derr != nil || got <= 0 {
		if expected > 0 {
			return fmt.Errorf("ffprobe could not read duration: %v", derr)
		}
		return nil // no expectation (e.g. partial test files)
	}
	if expected > 0 {
		tol := math.Max(60, 0.35*expected)
		if math.Abs(got-expected) > tol {
			return fmt.Errorf("duration mismatch: got %.0fs want %.0fs (tolerance %.0fs)", got, expected, tol)
		}
	}
	return nil
}

// pruneCache bounds retained completed cache files to CacheKeepGB (oldest
// removed first). Partial .part files are kept for resume and only removed
// when older than 14 days.
// Active cache files: cache filename -> reference count. pruneCache skips
// every path in this map so a finishing job can never evict a master another
// worker is still reading.
var (
	activeCacheMu   sync.Mutex
	activeCacheRefs = map[string]int{}
)

func acquireActiveCache(path string) {
	if path == "" {
		return
	}
	activeCacheMu.Lock()
	activeCacheRefs[path]++
	activeCacheMu.Unlock()
}

func releaseActiveCache(path string) {
	if path == "" {
		return
	}
	activeCacheMu.Lock()
	if n := activeCacheRefs[path]; n <= 1 {
		delete(activeCacheRefs, path)
	} else {
		activeCacheRefs[path] = n - 1
	}
	activeCacheMu.Unlock()
}

func isActiveCachePath(path string) bool {
	activeCacheMu.Lock()
	defer activeCacheMu.Unlock()
	return activeCacheRefs[path] > 0
}

// evictInactiveCache removes all non-active cached files and stale .part files
// (> 1h old) when the work volume runs below MinFreeGB, preventing workers from
// stalling forever in "pausing claims" until the job timeout hits.
func evictInactiveCache(cfg *Config) int64 {
	if cfg == nil {
		return 0
	}
	entries, err := os.ReadDir(cfg.cacheDir())
	if err != nil {
		return 0
	}
	var freed int64
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, ierr := e.Info()
		if ierr != nil {
			continue
		}
		full := filepath.Join(cfg.cacheDir(), e.Name())
		if strings.HasSuffix(e.Name(), ".part") {
			if !isActiveCachePath(strings.TrimSuffix(full, ".part")) && time.Since(info.ModTime()) > time.Hour {
				if os.Remove(full) == nil {
					freed += info.Size()
				}
			}
			continue
		}
		if isActiveCachePath(full) {
			continue
		}
		if os.Remove(full) == nil {
			freed += info.Size()
		}
	}
	return freed
}

func pruneCache(cfg *Config) {
	if cfg == nil {
		return
	}
	limit := int64(cfg.CacheKeepGB) << 30
	if limit <= 0 {
		limit = 15 << 30
	}
	pruneCacheWithLimit(cfg, limit)
}

// pruneCacheWithLimit is pruneCache with an explicit byte budget so tests can
// exercise eviction without multi-GB files.
func pruneCacheWithLimit(cfg *Config, limit int64) {
	if cfg == nil {
		return
	}
	entries, err := os.ReadDir(cfg.cacheDir())
	if err != nil {
		return
	}
	type cf struct {
		path string
		size int64
		mod  time.Time
	}
	var removable []cf
	var total int64
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, ierr := e.Info()
		if ierr != nil {
			continue
		}
		full := filepath.Join(cfg.cacheDir(), e.Name())
		if strings.HasSuffix(e.Name(), ".part") {
			if !isActiveCachePath(strings.TrimSuffix(full, ".part")) && time.Since(info.ModTime()) > 14*24*time.Hour {
				os.Remove(full)
			}
			continue
		}
		total += info.Size()
		if isActiveCachePath(full) {
			continue
		}
		removable = append(removable, cf{path: full, size: info.Size(), mod: info.ModTime()})
	}
	if limit <= 0 {
		limit = 15 << 30
	}
	if total <= limit {
		return
	}
	sort.Slice(removable, func(i, j int) bool { return removable[i].mod.Before(removable[j].mod) })
	for _, f := range removable {
		if total <= limit {
			break
		}
		if os.Remove(f.path) == nil {
			total -= f.size
		}
	}
}

// ── maintenance: auto-recovery, queue stats, alerts ────────────────────────

func maintenanceLoop(ctx context.Context, client *database.Client, cfg *Config) {
	// Small initial delay so boot logs settle.
	if !sleepCtx(ctx, 2*time.Minute) {
		return
	}
	var lastBacklogAlert time.Time
	ticker := time.NewTicker(15 * time.Minute)
	defer ticker.Stop()
	run := func() {
		if n, err := client.RequeueExhaustedProcessingJobs(cfg.MaxAttempts, cfg.RecoverAfter); err != nil {
			cfg.Logger.Warn("[%s] maintenance requeue: %v", cfg.NodeID, err)
		} else if n > 0 {
			msg := fmt.Sprintf("%s auto-reopened %d failed job(s) (exhausted retries, transient errors)", cfg.NodeID, n)
			cfg.Logger.Info("[%s] maintenance: %s", cfg.NodeID, msg)
			sendAlert(cfg, msg)
		}
		if n, rerr := client.ReconcileMasterOutstanding(); rerr != nil {
			cfg.Logger.Warn("[%s] maintenance master outstanding reconcile: %v", cfg.NodeID, rerr)
		} else if n > 0 {
			cfg.Logger.Info("[%s] maintenance cleared %d stale master outstanding reserve row(s)", cfg.NodeID, n)
		}
		p, pr, f, d, err := client.GetProcessingQueueStats()
		if err != nil {
			cfg.Logger.Warn("[%s] maintenance queue stats: %v", cfg.NodeID, err)
			return
		}
		cfg.Logger.Info("[%s] queue: pending=%d processing=%d failed=%d done=%d", cfg.NodeID, p, pr, f, d)
		if cfg.BacklogAlert > 0 && p >= cfg.BacklogAlert && time.Since(lastBacklogAlert) > time.Hour {
			lastBacklogAlert = time.Now()
			sendAlert(cfg, fmt.Sprintf("%s processing backlog: %d pending, %d processing, %d failed", cfg.NodeID, p, pr, f))
		}
	}
	run()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run()
		}
	}
}

func sendAlert(cfg *Config, msg string) {
	if cfg == nil || strings.TrimSpace(cfg.AlertWebhook) == "" {
		return
	}
	body, _ := json.Marshal(map[string]string{"content": msg})
	req, err := http.NewRequest(http.MethodPost, cfg.AlertWebhook, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		cfg.Logger.Warn("[%s] alert webhook: %v", cfg.NodeID, err)
		return
	}
	resp.Body.Close()
}

// uploadToPlaybackHosts uploads the processed file to every available
// playback host (skipping hosts that already succeeded per the journal) and
// journals each result. Returns host → link and the embed URL.
func uploadToPlaybackHosts(filename, filePath, fileHash string, fileSize int64, cfg *Config) (map[string]string, string, error) {
	sc := server.Config
	if sc == nil {
		return nil, "", fmt.Errorf("server config not loaded")
	}
	upl := uploader.NewMultiHostUploader(
		sc.VoeSXAPIKey,
		sc.StreamtapeLogin,
		sc.StreamtapeKey,
		sc.MixdropEmail,
		sc.MixdropToken,
		sc.LuluStreamKey,
		sc.DoodStreamKey,
		sc.Upload18Key,
		sc.DroploadKey,
		sc.FileHostKey,
		sc.SaveFilesKey,
		&uploadLogAdapter{cfg.Logger},
	)

	allHosts := upl.AvailableHosts()
	if len(allHosts) == 0 {
		return nil, "", fmt.Errorf("no playback upload hosts configured")
	}

	completed := map[string]bool{}
	if fileHash != "" {
		if hosts, herr := server.LoadCompletedHosts(fileHash); herr == nil {
			for _, h := range hosts {
				if !uploader.IsMasterHost(h) {
					completed[h] = true
				}
			}
		}
	}
	var hostsToTry []string
	for _, h := range allHosts {
		if !completed[h] {
			hostsToTry = append(hostsToTry, h)
		}
	}

	links := map[string]string{}
	// Recover links already earned by previous attempts (possibly in an earlier
	// processor session on a different runner) — LoadJournalByHash merges the
	// local journal with Supabase, so DB-only journal entries are covered.
	if fileHash != "" {
		if entries, jerr := server.LoadJournalByHash(fileHash); jerr == nil {
			for _, e := range entries {
				if e.Status != "success" || e.Link == "" || uploader.IsMasterHost(e.Host) {
					continue
				}
				if _, exists := links[e.Host]; !exists {
					links[e.Host] = e.Link
				}
			}
		}
	}

	if len(hostsToTry) > 0 {
		cfg.Logger.Info("processing: %s uploading to %d playback hosts (%d already done)", filename, len(hostsToTry), len(completed))
		results := upl.UploadSelected(filePath, hostsToTry)
		for _, r := range results {
			status := "success"
			errMsg := ""
			if r.Error != nil {
				status = "failed"
				errMsg = r.Error.Error()
			}
			if fileHash != "" {
				if jerr := server.SaveJournalEntry(fileHash, filename, r.Host, status, r.DownloadLink, fileSize, errMsg); jerr != nil {
					cfg.Logger.Warn("processing: journal write failed for %s/%s: %v", filename, r.Host, jerr)
				}
			}
			if r.Error != nil {
				cfg.Logger.Warn("processing: [%s] failed for %s: %v", r.Host, filename, r.Error)
				continue
			}
			if r.DownloadLink != "" {
				links[r.Host] = r.DownloadLink
				cfg.Logger.Info("processing: [%s] uploaded — %s", r.Host, r.DownloadLink)
			}
		}
	}

	if len(links) == 0 {
		return nil, "", fmt.Errorf("all playback hosts failed for %s", filename)
	}
	embedURL := ""
	for _, h := range allHosts {
		if l := links[h]; l != "" {
			if e := channel.EmbedURLForLink(h, l); e != "" {
				embedURL = e
				break
			}
		}
	}
	return links, embedURL, nil
}

// fanoutPublishMinHosts is how many playback-host links the journal must hold
// before a retry publishes the recording straight from it instead of pulling the
// master back down. A full fan-out is 8-10 hosts; 6 tolerates a couple of hosts
// that were skipped (daily limit, retired host) without publishing a stub whose
// player has almost no sources.
const fanoutPublishMinHosts = 6

// journalFanout returns the playback links an earlier attempt already earned for
// this file hash (journal success rows, master-archive hosts excluded), plus a
// ready embed URL. ok is false when the journal does not cover the fan-out yet,
// in which case the caller must do the full download → process → upload path.
func journalFanout(fileHash string) (links map[string]string, embedURL string, ok bool) {
	if fileHash == "" {
		return nil, "", false
	}
	entries, err := server.LoadJournalByHash(fileHash)
	if err != nil || len(entries) == 0 {
		return nil, "", false
	}
	links = playbackLinksFromJournal(entries)
	if len(links) < fanoutPublishMinHosts {
		return nil, "", false
	}
	// Deterministic pick so two attempts of the same recording agree on the embed.
	hosts := make([]string, 0, len(links))
	for h := range links {
		hosts = append(hosts, h)
	}
	sort.Strings(hosts)
	for _, h := range hosts {
		if e := channel.EmbedURLForLink(h, links[h]); e != "" {
			embedURL = e
			break
		}
	}
	return links, embedURL, true
}

// playbackLinksFromJournal keeps the successful, non-master (i.e. site-facing
// playback) journal links per host. Master-archive hosts are excluded for the
// same reason the reconcile sweep excludes them: their URLs are download pages,
// not players, and must never reach the site's server switcher.
func playbackLinksFromJournal(entries []database.UploadJournal) map[string]string {
	links := map[string]string{}
	for _, e := range entries {
		if e.Status != "success" || e.Link == "" || uploader.IsMasterHost(e.Host) {
			continue
		}
		if _, exists := links[e.Host]; !exists {
			links[e.Host] = e.Link
		}
	}
	return links
}

// embeddableMasterLinksFromJournal returns the live AnonDrop/MewPocket master
// links recorded in the journal. These are the only archive-tier copies that
// are also valid players (via /api/player), so they belong in upload_links
// next to the playback fan-out. Deleted/failed rows are ignored.
func embeddableMasterLinksFromJournal(entries []database.UploadJournal) map[string]string {
	links := map[string]string{}
	for _, e := range entries {
		if !uploader.IsEmbeddableMasterHost(e.Host) || e.Status != "success" || e.Link == "" {
			continue
		}
		if _, exists := links[e.Host]; !exists {
			links[e.Host] = e.Link
		}
	}
	return links
}

// mergeEmbeddableMasterLinks adds live AnonDrop/MewPocket journal links to the
// playback fan-out map before it is persisted. save_recording_with_links
// replaces a recording's upload_links with exactly the links passed in, so
// without this merge the processor's playback save wipes the AnonDrop /
// MewPocket rows the recording node published at enqueue time. Cleanup later
// removes a row again only when that master copy is actually deleted.
func mergeEmbeddableMasterLinks(links map[string]string, fileHash string) map[string]string {
	if fileHash == "" {
		return links
	}
	entries, err := server.LoadJournalByHash(fileHash)
	if err != nil || len(entries) == 0 {
		return links
	}
	extra := embeddableMasterLinksFromJournal(entries)
	if len(extra) == 0 {
		return links
	}
	merged := make(map[string]string, len(links)+len(extra))
	for host, link := range links {
		merged[host] = link
	}
	for host, link := range extra {
		if _, exists := merged[host]; !exists {
			merged[host] = link
		}
	}
	return merged
}

// persistRecording writes the recording row + its links (+ thumbnails when the
// job produced any). Empty strings/maps are omitted by the database layer, so a
// job that ran without thumbnails never wipes assets an earlier attempt saved.
func persistRecording(username, filename string, rec *database.Recording, fileSize int64, dur float64, embedURL string, links map[string]string, th channel.ThumbnailResult, fileHash string) error {
	timestamp := rec.Timestamp
	if timestamp == "" {
		timestamp = time.Now().UTC().Format("2006-01-02T15:04:05Z")
	}
	if fileSize <= 0 {
		fileSize = rec.Filesize
	}
	links = mergeEmbeddableMasterLinks(links, fileHash)
	if err := server.SaveRecordingWithLinksWithMirrors(
		username, filename, timestamp,
		rec.RoomTitle, rec.Tags, rec.Viewers,
		rec.Resolution, rec.Framerate, fileSize, dur,
		rec.Gender, rec.EndReason,
		embedURL, th.ThumbURL, th.SpriteURL, th.PreviewURL,
		th.ThumbMirrors, th.SpriteMirrors, th.PreviewMirrors,
		links,
	); err != nil {
		return fmt.Errorf("save recording metadata: %w", err)
	}
	return nil
}

func masterQuotaProviderForHost(host string) string {
	switch host {
	case "Uploadg":
		return uploader.MasterQuotaProviderUploadg
	case "GoFileMaster":
		return uploader.MasterQuotaProviderGoFile
	case "AnonDrop":
		return "anondrop"
	case "Yukisbox":
		return "yukisbox"
	case "MewPocket":
		return "mewpocket"
	case "Origrid":
		return "origrid"
	case "FreeDL":
		return "freedl"
	default:
		return strings.ToLower(host)
	}
}

func masterCopyHosts(copies map[string]MasterCopy) []string {
	hosts := make([]string, 0, len(copies))
	for h := range copies {
		hosts = append(hosts, h)
	}
	sort.Strings(hosts)
	return hosts
}

func ensureMP4Name(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if ext == ".mp4" {
		return name
	}
	base := strings.TrimSuffix(name, filepath.Ext(name))
	return base + ".mp4"
}

// ffmpegProcess turns the downloaded recording into a streamable MP4
// (faststart: moov atom before mdat). Used as fallback when ffprobe fails on
// the raw master; honors both CompressMode ("always") and legacy cfg.Compress
// and aligns repair/encoding flags with media.go.
func ffmpegProcess(ctx context.Context, in, out string, cfg *Config, warnf func(string, ...any)) error {
	args := []string{
		"-y", "-hide_banner", "-loglevel", "error", "-nostats",
		"-fflags", "+genpts",
		"-i", in,
		"-map", "0:v:0",
		"-map", "0:a:0?",
	}
	alwaysCompress := false
	if cfg != nil {
		mode := strings.ToLower(strings.TrimSpace(cfg.CompressMode))
		alwaysCompress = cfg.Compress || mode == "always" || mode == "true" || mode == "1" || mode == "yes" || mode == "on"
	}
	if alwaysCompress {
		crf := 18
		preset := "faster"
		audioBitrate := "192k"
		if cfg.CRF > 0 {
			crf = cfg.CRF
		}
		if cfg.Preset != "" {
			preset = cfg.Preset
		}
		if cfg.AudioBitrate != "" {
			audioBitrate = cfg.AudioBitrate
		}
		args = append(args,
			"-c:v", "libx264", "-preset", preset, "-crf", strconv.Itoa(crf),
			"-profile:v", "high", "-pix_fmt", "yuv420p",
			"-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
			"-c:a", "aac", "-b:a", audioBitrate,
			"-movflags", "+faststart+write_colr",
			"-avoid_negative_ts", "make_zero",
			"-max_muxing_queue_size", "4096",
			"-f", "mp4", out)
	} else {
		args = append(args,
			"-c", "copy",
			"-movflags", "+faststart",
			"-avoid_negative_ts", "make_zero",
			"-max_muxing_queue_size", "4096",
			"-f", "mp4", out)
	}
	cmd := config.FFmpegCommandContext(ctx, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	st, err := os.Stat(out)
	if err != nil || st.Size() == 0 {
		return fmt.Errorf("ffmpeg produced no output")
	}
	return nil
}

type uploadLogAdapter struct{ l Logger }

func (u *uploadLogAdapter) Info(format string, a ...any)  { u.l.Info(format, a...) }
func (u *uploadLogAdapter) Error(format string, a ...any) { u.l.Error(format, a...) }

// ─── MewPocket master cleanup ───────────────────────────────────────────────
//
// MewPocket is the transfer buffer of the master tier, not the permanent
// archive: a recording is copied there when Uploadg cannot serve it (daily API
// download limit) or refuses it. Once the playback fan-out has landed, that copy
// has done its job and is deleted — the operator's storage is not a second
// archive.
//
// Default: the copy is deleted after EVERY completed fan-out, including when
// MewPocket holds the only master (operator decision 2026-12-18: MewPocket is
// storage to be reclaimed, the playback hosts are the deliverable).
// MEWPOCKET_KEEP_SOLE_MASTER=1 keeps the copy when it is the only master — the
// safer choice if you ever want to re-distribute a recording whose playback
// copies died. MEWPOCKET_DELETE_AFTER_FANOUT=0 disables the cleanup entirely.

// mewPocketCleanupPlan reports the MewPocket file name to reclaim and whether
// that copy is the recording's ONLY master (no Uploadg/Origrid success row).
// An empty name means there is nothing to reclaim.
func mewPocketCleanupPlan(entries []database.UploadJournal) (name string, soleMaster bool) {
	var mpLink string
	otherMaster := false
	for _, e := range entries {
		if e.Status != "success" || e.Link == "" {
			continue
		}
		switch e.Host {
		case "MewPocket":
			if mpLink == "" {
				mpLink = e.Link
			}
		case "Uploadg", "Origrid", "GoFileMaster", "AnonDrop", uploader.YukisboxHost:
			otherMaster = true
		}
	}
	if mpLink == "" {
		return "", false
	}
	name = uploader.MewPocketNameFromURL(mpLink)
	// Hard guard: never reclaim thumbnails, sprites, or previews from MewPocket.
	if !uploader.IsMewPocketVideoFile(name) {
		return "", false
	}
	return name, !otherMaster
}

// cleanupMewPocketMaster frees the finished recording's MewPocket copy.
//
// The copy is transfer storage, not the archive, so it goes as soon as the
// recording has a master elsewhere. When MewPocket is holding the ONLY master
// (the recorder archived there because Uploadg refused the file), the master is
// first MOVED to Uploadg — the file is still in the local cache, and Uploadg
// accepts uploads even while its API reads are quota-blocked — and only then is
// the transfer copy dropped. That keeps exactly one stored copy at every moment
// and keeps Uploadg as the permanent archive.
//
// If the promotion cannot run (no local copy, no UPLOADG_TOKEN, upload failure)
// the MewPocket copy is KEPT and the reason logged: a dead link with eight
// playback copies and no master is worse than a temp file.
// MEWPOCKET_DELETE_AFTER_FANOUT=0 disables the cleanup entirely.
func cleanupMewPocketMaster(job *database.ProcessingJob, localPath string, logf, warnf func(string, ...any)) {
	if strings.TrimSpace(os.Getenv("MEWPOCKET_DELETE_AFTER_FANOUT")) == "0" {
		return
	}
	if job == nil || job.FileHash == "" {
		return
	}
	entries, err := server.LoadJournalByHash(job.FileHash)
	if err != nil || len(entries) == 0 {
		return
	}
	keepSole := strings.TrimSpace(os.Getenv("MEWPOCKET_KEEP_SOLE_MASTER")) == "1"
	forceDelete := strings.TrimSpace(os.Getenv("MEWPOCKET_FORCE_DELETE_AFTER_FANOUT")) == "1"
	name, soleMaster := mewPocketCleanupPlan(entries)
	if name == "" {
		return
	}
	// The transfer copy is the ONLY master: promote it to Uploadg when possible.
	// By default we keep it if promotion fails so we never lose the last archive
	// copy; set MEWPOCKET_FORCE_DELETE_AFTER_FANOUT=1 to always free MewPocket
	// storage once playback fan-out has completed.
	if soleMaster {
		if keepSole {
			logf("processing: %s kept on MewPocket (MEWPOCKET_KEEP_SOLE_MASTER=1 — it is the only master copy)", job.Filename)
			return
		}
		if !promoteSoleMasterToArchive(job, localPath, "MewPocket", logf, warnf) {
			if !forceDelete {
				return
			}
			warnf("processing: %s deleting from MewPocket without a durable master (MEWPOCKET_FORCE_DELETE_AFTER_FANOUT=1)", job.Filename)
		}
	}
	if err := uploader.DeleteMasterFile(name); err != nil {
		warnf("processing: could not delete %s from MewPocket: %v", name, err)
		return
	}
	// Mark the journal row so the download leg never chases a deleted file.
	if jerr := server.SaveJournalEntry(job.FileHash, job.Filename, "MewPocket", "deleted", "", 0, "removed after fan-out"); jerr != nil {
		warnf("processing: could not mark the MewPocket copy of %s as deleted: %v", job.Filename, jerr)
	}
	if derr := server.DeleteUploadLinkByFilename(job.Filename, "MewPocket"); derr != nil {
		warnf("processing: could not remove MewPocket upload_link for %s: %v", job.Filename, derr)
	}
	logf("processing: %s deleted from MewPocket (fan-out complete, master freed)", job.Filename)
}

// promoteSoleMasterToArchive moves a fallback-tier-only master into the
// permanent Uploadg archive. It reports whether the recording now has a master
// elsewhere, i.e. whether the transfer copy may be deleted.
func journalHasDurableMaster(entries []database.UploadJournal) bool {
	for _, e := range entries {
		if e.Status == "success" && e.Link != "" && uploader.IsDurableMasterHost(e.Host) {
			return true
		}
	}
	return false
}

func promoteSoleMasterToArchive(job *database.ProcessingJob, localPath, host string, logf, warnf func(string, ...any)) bool {
	if host == "" {
		host = "fallback host"
	}
	path := localPath
	st, err := os.Stat(path)
	if path == "" || err != nil || st.Size() == 0 {
		logf("processing: %s kept on %s (no local master to promote)", job.Filename, host)
		return false
	}
	entries, _ := server.LoadJournalByHash(job.FileHash)
	if journalHasDurableMaster(entries) {
		return true
	}
	done := map[string]bool{}
	for _, e := range entries {
		if e.Status == "success" && e.Link != "" {
			done[e.Host] = true
		}
	}
	// A synchronous promotion inside the job must not park the worker on a
	// saturated archive host. scheduleMasterRepair has already queued a durable
	// backfill holding an active-cache reference, so skipping backed-off hosts
	// here (and keeping the transfer copy) lets the background repair finish
	// the move once the host recovers.
	mu := uploader.NewMastersUploaderWithWait(2 * time.Minute)
	primary := mu.PrimaryHostsForSize(st.Size())
	pending := make([]string, 0, len(primary))
	deferred := make([]string, 0, len(primary))
	for _, h := range primary {
		if done[h] || strings.EqualFold(h, host) {
			continue
		}
		if uploader.HostBackedOff(h) {
			deferred = append(deferred, h)
			continue
		}
		pending = append(pending, h)
	}
	if len(pending) == 0 {
		if len(deferred) > 0 {
			logf("processing: %s kept on %s (promotion to %s deferred to durable backfill while host is backed off)",
				job.Filename, host, strings.Join(deferred, ","))
		} else {
			logf("processing: %s kept on %s (no primary master host available to promote to)", job.Filename, host)
		}
		return false
	}
	logf("processing: %s promoting sole %s copy to primary hosts %s", job.Filename, host, strings.Join(pending, ","))
	results := mu.UploadTo(path, pending)
	durableOK := false
	for _, r := range results {
		status := "failed"
		errMsg := ""
		if r.Error != nil {
			errMsg = r.Error.Error()
			if strings.Contains(strings.ToLower(errMsg), "daily upload budget exhausted") {
				status = "skipped_quota"
			}
			warnf("processing: promote %s [%s] failed: %v", job.Filename, r.Host, r.Error)
		} else {
			status = "success"
			if uploader.IsDurableMasterHost(r.Host) {
				durableOK = true
			}
			logf("processing: %s moved/promoted to %s — %s", job.Filename, r.Host, r.DownloadLink)
		}
		if job.FileHash != "" {
			if jerr := server.SaveJournalEntryWithAccount(job.FileHash, job.Filename, r.Host, status, r.DownloadLink, r.AccountKey, st.Size(), errMsg); jerr != nil {
				warnf("processing: promote journal write failed for %s/%s: %v", job.Filename, r.Host, jerr)
			}
		}
	}
	if !durableOK {
		warnf("processing: %s kept on %s (no durable primary promotion succeeded)", job.Filename, host)
	}
	return durableOK
}

// promoteSoleMasterToUploadg is the historical MewPocket call signature kept
// for tests.
func promoteSoleMasterToUploadg(job *database.ProcessingJob, localPath string, logf, warnf func(string, ...any)) bool {
	return promoteSoleMasterToArchive(job, localPath, "MewPocket", logf, warnf)
}

// goFileContentID pulls the GoFile content id out of a resolved direct link:
// https://store-eu-par-25.gofile.io/download/web/<id>/<name> -> <id>.
func goFileContentID(link string) string {
	const marker = "/download/web/"
	i := strings.Index(link, marker)
	if i < 0 {
		return ""
	}
	rest := link[i+len(marker):]
	if j := strings.IndexAny(rest, "/?#"); j >= 0 {
		rest = rest[:j]
	}
	return rest
}

// cleanupGoFileMaster drops the GoFile transfer copy once the recording is
// safe on the permanent archive. Same rule as the MewPocket copy: if GoFile
// holds the ONLY master, it is moved to Uploadg first and kept when that move
// fails. Deletion is best effort — GoFile also expires untouched files on its
// own, and the copy is worthless once Uploadg has the recording.
func cleanupGoFileMaster(job *database.ProcessingJob, localPath string, logf, warnf func(string, ...any)) {
	if job == nil || job.FileHash == "" {
		return
	}
	entries, err := server.LoadJournalByHash(job.FileHash)
	if err != nil || len(entries) == 0 {
		return
	}
	var gfLink string
	otherMaster := false
	for _, e := range entries {
		if e.Status != "success" || e.Link == "" {
			continue
		}
		switch e.Host {
		case uploader.GoFileMasterHost:
			if gfLink == "" {
				gfLink = e.Link
			}
		case "Uploadg", "Origrid", "MewPocket", "AnonDrop", uploader.YukisboxHost:
			otherMaster = true
		}
	}
	if gfLink == "" {
		return
	}
	if !otherMaster {
		keepSole := strings.TrimSpace(os.Getenv("MEWPOCKET_KEEP_SOLE_MASTER")) == "1"
		if keepSole {
			logf("processing: %s kept on GoFile (MEWPOCKET_KEEP_SOLE_MASTER=1 — it is the only master copy)", job.Filename)
			return
		}
		if !promoteSoleMasterToArchive(job, localPath, "GoFile", logf, warnf) {
			return
		}
	}
	// Multi-copy policy: keep GoFile copies by default so the processor has
	// another source if Uploadg/AnonDrop fail; opt-in deletion remains
	// available with GOFILE_DELETE_AFTER_FANOUT=1.
	if strings.TrimSpace(os.Getenv("GOFILE_DELETE_AFTER_FANOUT")) != "1" {
		logf("processing: %s GoFile master copy kept (multi-copy retention)", job.Filename)
		return
	}
	id := goFileContentID(gfLink)
	accts := uploader.GoFileDownloadTokens()
	if id == "" || len(accts) == 0 {
		warnf("processing: %s — GoFile copy not deleted (id=%q, accounts=%d)", job.Filename, id, len(accts))
		return
	}
	up := uploader.NewGoFileMasterUploader()
	var delErr error
	for _, acct := range accts {
		if derr := up.DeleteContent(id, acct); derr == nil {
			delErr = nil
			break
		} else {
			delErr = derr
		}
	}
	if delErr != nil {
		warnf("processing: could not delete %s from GoFile (tried %d account(s)): %v", job.Filename, len(accts), delErr)
		return
	}
	if jerr := server.SaveJournalEntry(job.FileHash, job.Filename, uploader.GoFileMasterHost, "deleted", "", 0, "removed after fan-out"); jerr != nil {
		warnf("processing: could not mark the GoFile copy of %s as deleted: %v", job.Filename, jerr)
	}
	logf("processing: %s deleted from GoFile (fan-out complete, transfer copy freed)", job.Filename)
}

// cleanupAnonDropMaster drops the AnonDrop transfer copy once the recording is
// safe on the permanent archive. Same rule as the MewPocket/GoFile copies: if
// AnonDrop holds the ONLY master, promote it to Uploadg first and keep it when
// that move fails. Deletion needs the fleet AnonDrop key (published in
// app_settings by the uploader); when no key is available the copy is kept and
// the reason logged.
func cleanupAnonDropMaster(job *database.ProcessingJob, localPath string, logf, warnf func(string, ...any)) {
	if job == nil || job.FileHash == "" {
		return
	}
	entries, err := server.LoadJournalByHash(job.FileHash)
	if err != nil || len(entries) == 0 {
		return
	}
	var adLink, adAccountKey string
	otherMaster := false
	for _, e := range entries {
		if e.Status != "success" || e.Link == "" {
			continue
		}
		switch e.Host {
		case uploader.AnonDropHost:
			if adLink == "" {
				adLink = e.Link
				adAccountKey = e.AccountKey
			}
		case "Uploadg", "Origrid", "GoFileMaster", "MewPocket", uploader.YukisboxHost:
			otherMaster = true
		}
	}
	if adLink == "" {
		return
	}
	if !otherMaster {
		if strings.TrimSpace(os.Getenv("MEWPOCKET_KEEP_SOLE_MASTER")) == "1" {
			logf("processing: %s kept on AnonDrop (MEWPOCKET_KEEP_SOLE_MASTER=1 — it is the only master copy)", job.Filename)
			return
		}
		if !promoteSoleMasterToArchive(job, localPath, uploader.AnonDropHost, logf, warnf) {
			return
		}
	}
	// AnonDrop is unlimited free storage/transfer: keep this permanent
	// secondary master copy. Explicit deletion requires ANONDROP_DELETE_AFTER_FANOUT=1.
	if strings.TrimSpace(os.Getenv("ANONDROP_DELETE_AFTER_FANOUT")) != "1" {
		logf("processing: %s AnonDrop master copy kept (multi-copy retention)", job.Filename)
		return
	}
	up := uploader.NewAnonDropUploader()
	if derr := up.DeleteLinkWithAccount(adLink, adAccountKey); derr != nil {
		warnf("processing: could not delete %s from AnonDrop: %v", job.Filename, derr)
		return
	}
	if jerr := server.SaveJournalEntry(job.FileHash, job.Filename, uploader.AnonDropHost, "deleted", "", 0, "removed after fan-out"); jerr != nil {
		warnf("processing: could not mark the AnonDrop copy of %s as deleted: %v", job.Filename, jerr)
	}
	if derr := server.DeleteUploadLinkByFilename(job.Filename, uploader.AnonDropHost); derr != nil {
		warnf("processing: could not remove AnonDrop upload_link for %s: %v", job.Filename, derr)
	}
	logf("processing: %s deleted from AnonDrop (fan-out complete, transfer copy freed)", job.Filename)
}

// cleanupYukisboxMaster drops the Yukisbox transfer copy once the recording is
// safe on the permanent archive. Same rule as the other transfer tiers: if
// Yukisbox holds the ONLY master, promote it to Uploadg first and keep it when
// that move fails. Deletion requires YUKISBOX_USERHASH (the account that owns
// the upload); anonymous copies cannot be deleted, so they are kept with a
// warning instead of being reported deleted.
func cleanupYukisboxMaster(job *database.ProcessingJob, localPath string, logf, warnf func(string, ...any)) {
	if job == nil || job.FileHash == "" {
		return
	}
	entries, err := server.LoadJournalByHash(job.FileHash)
	if err != nil || len(entries) == 0 {
		return
	}
	var ybLink string
	otherMaster := false
	for _, e := range entries {
		if e.Status != "success" || e.Link == "" {
			continue
		}
		switch e.Host {
		case uploader.YukisboxHost:
			if ybLink == "" {
				ybLink = e.Link
			}
		case "Uploadg", "Origrid", "GoFileMaster", "MewPocket", uploader.AnonDropHost:
			otherMaster = true
		}
	}
	if ybLink == "" {
		return
	}
	if !otherMaster {
		if strings.TrimSpace(os.Getenv("MEWPOCKET_KEEP_SOLE_MASTER")) == "1" {
			logf("processing: %s kept on Yukisbox (MEWPOCKET_KEEP_SOLE_MASTER=1 — it is the only master copy)", job.Filename)
			return
		}
		if !promoteSoleMasterToArchive(job, localPath, uploader.YukisboxHost, logf, warnf) {
			return
		}
	}
	// Yukisbox is lifetime/no-bandwidth-limit for <=2GB files: keep it as a
	// redundant archive copy by default. Explicit deletion requires
	// YUKISBOX_DELETE_AFTER_FANOUT=1.
	if strings.TrimSpace(os.Getenv("YUKISBOX_DELETE_AFTER_FANOUT")) != "1" {
		logf("processing: %s Yukisbox master copy kept (multi-copy retention)", job.Filename)
		return
	}
	up := uploader.NewYukisboxUploader()
	if derr := up.DeleteLink(ybLink); derr != nil {
		warnf("processing: could not delete %s from Yukisbox: %v (copy kept)", job.Filename, derr)
		return
	}
	if jerr := server.SaveJournalEntry(job.FileHash, job.Filename, uploader.YukisboxHost, "deleted", "", 0, "removed after fan-out"); jerr != nil {
		warnf("processing: could not mark the Yukisbox copy of %s as deleted: %v", job.Filename, jerr)
	}
	logf("processing: %s deleted from Yukisbox (fan-out complete, transfer copy freed)", job.Filename)
}
