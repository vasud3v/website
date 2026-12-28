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
