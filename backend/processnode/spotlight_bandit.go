package processnode

import (
	"math"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

func highlightAgeDecay(updatedAt, now time.Time) float64 {
	if updatedAt.IsZero() {
		return 1
	}
	age := now.Sub(updatedAt)
	if age > highlightFreshnessTTL {
		age = highlightFreshnessTTL
	}
	if age <= highlightDecayStart {
		return 1
	}
	frac := float64(age-highlightDecayStart) / float64(highlightFreshnessTTL-highlightDecayStart)
	if frac < 0 {
		frac = 0
	}
	if frac > 1 {
		frac = 1
	}
	return 1.0 - 0.5*frac
}

// spotlightBanditDecision implements a lightweight UCB-style exploration
// policy for the featured spotlight:
//   - incumbent clips with enough watch feedback and poor completion/like rate
//     accrue fatigue, lowering their effective score so better moments rotate in;
//   - a new clip gets an exploration bonus that shrinks as the performer
//     accumulates feedback (so established performers exploit known-good clips,
//     while new/low-data performers try fresh candidates).
//
// It is intentionally conservative: without feedback it never replaces an
// incumbent that the deterministic shouldReplaceHighlight rule would keep.
func spotlightBanditDecision(existing *database.PerformerHighlight, newScore float64, stats database.PerformerClipStats, now time.Time) (replace bool, fatigue, explore float64) {
	if existing == nil || existing.ClipURL == "" {
		return true, 0, 0
	}
	if existing.Locked {
		return false, 0, 0
	}
	if stats.WatchEvents == 0 && stats.TotalViews == 0 && stats.TotalLikes == 0 {
		return false, 0, 0
	}
	if newScore < 0 {
		newScore = 0
	}
	age := now.Sub(existing.UpdatedAt)
	if existing.UpdatedAt.IsZero() {
		age = highlightFreshnessTTL
	}

	// Fatigue from measured outcomes. Need a minimum sample before trusting it.
	if stats.WatchEvents >= 5 {
		if stats.AvgCompletion > 0 && stats.AvgCompletion < 0.45 {
			fatigue += (0.45 - stats.AvgCompletion) * 0.55
		}
		if stats.TotalViews >= 20 {
			likeRate := float64(stats.TotalLikes) / float64(stats.TotalViews)
			if likeRate < 0.02 {
				fatigue += 0.08
			}
		}
	}
	if age > 7*24*time.Hour && stats.WatchEvents >= 5 && stats.AvgCompletion < 0.5 {
		fatigue += 0.08
	}
	if fatigue > 0.35 {
		fatigue = 0.35
	}

	// Exploration bonus for trying a fresh moment when feedback is sparse.
	samples := float64(stats.WatchEvents) + 0.1*float64(stats.TotalViews)
	explore = 0.12 / math.Sqrt(1.0+samples)
	if age < 48*time.Hour {
		// Give brand-new spotlights a short grace period.
		explore *= 0.25
	}

	effective := existing.Score * highlightAgeDecay(existing.UpdatedAt, now) * (1.0 - fatigue)
	return newScore+explore > effective, fatigue, explore
}

// shouldReplaceHighlightWithBandit is the worker-facing policy combining the
// deterministic score/age rule with the bandit adjustment above.
func shouldReplaceHighlightWithBandit(existing *database.PerformerHighlight, newScore float64, stats database.PerformerClipStats, now time.Time) bool {
	if shouldReplaceHighlight(existing, newScore, now) {
		return true
	}
	replace, _, _ := spotlightBanditDecision(existing, newScore, stats, now)
	return replace
}
