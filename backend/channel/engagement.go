package channel

import (
	"sort"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

const (
	engagementBucketSec = 10
	engagementMaxBuckets = 1080 // up to 3 hours of 10s buckets (~3-6 KB JSON)
)

type bucketAccum struct {
	tipTokens int
	tippers   map[string]struct{}
	chatters  map[string]struct{}
	goalHit   bool
	viewers   int
}

// EngagementCollector aggregates chat, tip, goal, and viewer signals into
// compact 10-second buckets without storing any raw chat text. All methods
// are safe for concurrent use and never block the recording loop.
type EngagementCollector struct {
	mu      sync.Mutex
	startAt time.Time
	buckets map[int]*bucketAccum
}

// NewEngagementCollector starts a new collector anchored to startAt.
func NewEngagementCollector(startAt time.Time) *EngagementCollector {
	if startAt.IsZero() {
		startAt = time.Now().UTC()
	}
	return &EngagementCollector{
		startAt: startAt,
		buckets: make(map[int]*bucketAccum),
	}
}

func (e *EngagementCollector) bucketAtLocked(now time.Time) *bucketAccum {
	offset := int(now.Sub(e.startAt).Seconds())
	if offset < 0 {
		offset = 0
	}
	slot := (offset / engagementBucketSec) * engagementBucketSec
	b, ok := e.buckets[slot]
	if !ok {
		if len(e.buckets) >= engagementMaxBuckets {
			return nil
		}
		b = &bucketAccum{
			tippers:  make(map[string]struct{}),
			chatters: make(map[string]struct{}),
		}
		e.buckets[slot] = b
	}
	return b
}

// RecordMessage counts a unique sender in the current 10s bucket (no message text stored).
func (e *EngagementCollector) RecordMessage(sender string, now time.Time) {
	if e == nil || sender == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if b := e.bucketAtLocked(now); b != nil {
		b.chatters[sender] = struct{}{}
	}
}

// RecordTip adds tip token volume and tracks unique tippers in the current 10s bucket.
func (e *EngagementCollector) RecordTip(sender string, tokens int, now time.Time) {
	if e == nil || tokens <= 0 {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if b := e.bucketAtLocked(now); b != nil {
		b.tipTokens += tokens
		if sender != "" {
			b.tippers[sender] = struct{}{}
		}
	}
}

// RecordGoalHit marks a room goal completion in the current 10s bucket.
func (e *EngagementCollector) RecordGoalHit(now time.Time) {
	if e == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if b := e.bucketAtLocked(now); b != nil {
		b.goalHit = true
	}
}

// RecordViewers records the latest viewer count (keeping max per 10s bucket).
func (e *EngagementCollector) RecordViewers(count int, now time.Time) {
	if e == nil || count <= 0 {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if b := e.bucketAtLocked(now); b != nil && count > b.viewers {
		b.viewers = count
	}
}

// Snapshot returns sorted compact buckets ready for persistence.
func (e *EngagementCollector) Snapshot() []database.EngagementBucket {
	if e == nil {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.buckets) == 0 {
		return nil
	}
	keys := make([]int, 0, len(e.buckets))
	for k := range e.buckets {
		keys = append(keys, k)
	}
	sort.Ints(keys)

	out := make([]database.EngagementBucket, 0, len(keys))
	for _, k := range keys {
		b := e.buckets[k]
		out = append(out, database.EngagementBucket{
			T:              k,
			TipTokens:      b.tipTokens,
			UniqueTippers:  len(b.tippers),
			UniqueChatters: len(b.chatters),
			GoalHit:        b.goalHit,
			ViewerCount:    b.viewers,
		})
	}
	return out
}

// Flush persists the collected engagement timeline to Supabase best-effort.
func (e *EngagementCollector) Flush(client *database.Client, filename, username string) error {
	if e == nil || client == nil {
		return nil
	}
	buckets := e.Snapshot()
	if len(buckets) == 0 {
		return nil
	}
	return client.SaveRecordingEngagement(database.RecordingEngagement{
		Filename:          filename,
		PerformerUsername: username,
		Buckets:           buckets,
		UpdatedAt:         time.Now().UTC(),
	})
}
