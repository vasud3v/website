package channel

import (
	"testing"
	"time"
)

func TestEngagementCollectorBucketsAndDedup(t *testing.T) {
	t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	c := NewEngagementCollector(t0)

	// Same sender spamming 3 messages counts as 1 unique chatter.
	c.RecordMessage("alice", t0.Add(2*time.Second))
	c.RecordMessage("alice", t0.Add(4*time.Second))
	c.RecordMessage("bob", t0.Add(6*time.Second))

	c.RecordTip("bob", 50, t0.Add(5*time.Second))
	c.RecordTip("bob", 100, t0.Add(7*time.Second))
	c.RecordTip("carol", 25, t0.Add(8*time.Second))
	c.RecordViewers(42, t0.Add(3*time.Second))
	c.RecordViewers(50, t0.Add(9*time.Second))
	c.RecordGoalHit(t0.Add(15 * time.Second))

	snaps := c.Snapshot()
	if len(snaps) != 2 {
		t.Fatalf("expected 2 buckets (0s and 10s), got %d (%#v)", len(snaps), snaps)
	}
	b0 := snaps[0]
	if b0.T != 0 || b0.UniqueChatters != 2 || b0.UniqueTippers != 2 || b0.TipTokens != 175 || b0.ViewerCount != 50 {
		t.Fatalf("unexpected bucket 0: %#v", b0)
	}
	b1 := snaps[1]
	if b1.T != 10 || !b1.GoalHit {
		t.Fatalf("unexpected bucket 1: %#v", b1)
	}
}

func TestObserveRoomTitleGoalDeltasAndHits(t *testing.T) {
	t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	c := NewEngagementCollector(t0)

	// Real cb.xxx title format seen live on mia_dynasty
	c.ObserveRoomTitle("Naked pussy playTicket Show after goal [3526 tokens left]", t0)
	c.ObserveRoomTitle("Naked pussy playTicket Show after goal [3326 tokens left]", t0.Add(30*time.Second))
	c.ObserveRoomTitle("Goal: dildo [0 tokens left]", t0.Add(60*time.Second))
	c.ObserveRoomTitle("GOAL REACHED!! Thanks everyone", t0.Add(90*time.Second))
	// Fraction format
	c.ObserveRoomTitle("Oil show [200/1000]", t0.Add(120*time.Second))
	c.ObserveRoomTitle("Oil show [350/1000]", t0.Add(150*time.Second))

	snaps := c.Snapshot()
	byT := map[int]int{}
	goalAt := map[int]bool{}
	for _, b := range snaps {
		byT[b.T] = b.TipTokens
		goalAt[b.T] = b.GoalHit
	}
	if byT[30] != 200 {
		t.Fatalf("expected 200 tip tokens at t=30s, got %d (all=%+v)", byT[30], snaps)
	}
	if byT[60] != 3326 || !goalAt[60] {
		t.Fatalf("expected 3326 tip tokens + goalHit at t=60s, got tokens=%d goal=%v", byT[60], goalAt[60])
	}
	if !goalAt[90] {
		t.Fatalf("expected goalHit at t=90s for GOAL REACHED title")
	}
	if byT[150] != 150 {
		t.Fatalf("expected 150 tip tokens from [200/1000]->[350/1000] at t=150s, got %d", byT[150])
	}
	// Non-goal unbracketed fraction (e.g. menu pricing "100/200") must be ignored
	if _, ok := ParseRoomGoalRemaining("fun vibes flash 100/200 cuddle"); ok {
		t.Fatal("expected unbracketed non-goal fraction to be ignored")
	}
	if rem, ok := ParseRoomGoalRemaining("goal flash 100/200"); !ok || rem != 100 {
		t.Fatalf("expected goal-labeled fraction rem=100, got rem=%d ok=%v", rem, ok)
	}
}

func TestScoreChatMessageAndHypeBuckets(t *testing.T) {
	emojis, hype := ScoreChatMessage("OMG SO HOT!!! 🔥🔥🔥")
	if emojis != 3 {
		t.Fatalf("expected 3 emojis, got %d", emojis)
	}
	if hype < 7 {
		t.Fatalf("expected strong hype score >=7, got %d", hype)
	}

	t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	c := NewEngagementCollector(t0)
	c.RecordChatEvent("alice", "hello", t0.Add(1*time.Second))
	c.RecordChatEvent("alice", "OMG WOW!!! 🔥🔥", t0.Add(3*time.Second))
	snaps := c.Snapshot()
	if len(snaps) != 1 {
		t.Fatalf("expected 1 bucket, got %d", len(snaps))
	}
	b := snaps[0]
	if b.UniqueChatters != 1 || b.MsgCount != 2 || b.EmojiCount != 2 || b.HypeScore < 6 {
		t.Fatalf("unexpected hype bucket: %+v", b)
	}
}
