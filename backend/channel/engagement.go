package channel

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

var (
	// Matches "[3526 tokens left]", "1200 tk remaining", "Goal: ... [250 tks left]"
	goalTokensLeftRe = regexp.MustCompile(`(?i)\b(\d{1,6})\s*(?:tokens?|tkns?|tks?)\s+(?:left|remaining|to\s+go)\b`)
	// Matches "[1200/2000]" bracketed goal counters or "goal ... 1200/2000"
	goalFractionRe = regexp.MustCompile(`(?:\[\s*(\d{1,6})\s*/\s*(\d{2,6})\s*\]|(?i:\b(?:goal|tip|tokens?|left|remaining)\b[^0-9]{0,20}(\d{1,6})\s*/\s*(\d{2,6})))`)
	// Matches explicit goal completion text in room titles
	goalReachedRe = regexp.MustCompile(`(?i)\b(?:goal\s+(?:reached|achieved|met|completed|hit)|all\s+goals\s+(?:reached|done))\b`)
)

// ParseRoomGoalRemaining extracts the remaining token count from a live room
// title (e.g. "[3526 tokens left]" or "[1200/2000]"), returning (0, false) if
// no recognizable goal counter is present.
func ParseRoomGoalRemaining(title string) (remaining int, ok bool) {
	if title == "" {
		return 0, false
	}
	if m := goalTokensLeftRe.FindStringSubmatch(title); len(m) == 2 {
		if n, err := strconv.Atoi(m[1]); err == nil && n >= 0 {
			return n, true
		}
	}
	if m := goalFractionRe.FindStringSubmatch(title); len(m) == 5 {
		sCur, sTarget := m[1], m[2]
		if sCur == "" {
			sCur, sTarget = m[3], m[4]
		}
		cur, err1 := strconv.Atoi(sCur)
		target, err2 := strconv.Atoi(sTarget)
		if err1 == nil && err2 == nil && target >= 50 && cur >= 0 && cur <= target*2 {
			rem := target - cur
			if rem < 0 {
				rem = 0
			}
			return rem, true
		}
	}
	return 0, false
}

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
	mu                sync.Mutex
	startAt           time.Time
	buckets           map[int]*bucketAccum
	hasGoalRemaining  bool
	lastGoalRemaining int
	lastGoalTitleHit  bool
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

// ObserveRoomTitle tracks live tip deltas and goal completions directly from
// room_title goal counters (e.g. "[3526 tokens left]" dropping to "[3326 tokens
// left]" records 200 tip tokens; hitting 0 or "goal reached" records a goal hit).
func (e *EngagementCollector) ObserveRoomTitle(title string, now time.Time) {
	if e == nil || strings.TrimSpace(title) == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	if goalReachedRe.MatchString(title) {
		if !e.lastGoalTitleHit {
			if b := e.bucketAtLocked(now); b != nil {
				b.goalHit = true
			}
			e.lastGoalTitleHit = true
		}
		return
	}
	e.lastGoalTitleHit = false

	rem, ok := ParseRoomGoalRemaining(title)
	if !ok {
		return
	}
	if e.hasGoalRemaining {
		if rem < e.lastGoalRemaining {
			delta := e.lastGoalRemaining - rem
			// Ignore implausibly huge jumps (e.g. performer swapped to a smaller goal)
			if delta > 0 && delta <= 25000 {
				if b := e.bucketAtLocked(now); b != nil {
					b.tipTokens += delta
				}
			}
			if rem == 0 && e.lastGoalRemaining > 0 {
				if b := e.bucketAtLocked(now); b != nil {
					b.goalHit = true
				}
			}
		}
	}
	e.lastGoalRemaining = rem
	e.hasGoalRemaining = true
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
