package processnode

import (
	"github.com/teacat/chaturbate-dvr/database"
)

// persistMomentCandidates stores scored candidate windows for offline training
// and analysis. Failures are non-fatal: migration 044 may not be applied yet,
// and clip generation must never depend on the analytics table.
func persistMomentCandidates(
	client *database.Client,
	recordingID, username string,
	selection momentSelection,
	logf, warnf func(string, ...any),
) {
	if client == nil || recordingID == "" || len(selection.Candidates) == 0 {
		return
	}
	rows := make([]database.MomentCandidate, 0, len(selection.Candidates))
	for _, c := range selection.Candidates {
		rows = append(rows, database.MomentCandidate{
			RecordingID:       recordingID,
			PerformerUsername: username,
			StartSec:          float64(c.StartSec),
			DurationSec:       float64(c.DurationSec),
			Features:          c.Features,
			HeuristicScore:    c.HeuristicScore,
			ModelScore:        c.ModelScore,
			ModelVersion:      c.ModelVersion,
			Selected:          c.Selected,
			Reason:            c.Reason,
		})
	}
	if err := client.ReplaceMomentCandidates(recordingID, rows); err != nil {
		if warnf != nil {
			warnf("moment_candidates: store failed for %s: %v", recordingID, err)
		}
	}
}
