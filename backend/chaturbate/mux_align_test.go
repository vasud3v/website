package chaturbate

import "testing"

func TestComputeAlignedMinTimesPreservesAVOffset(t *testing.T) {
	// Video (90kHz) starts at 100.0s; audio (48kHz) starts at 98.2s.
	// Shared origin must be 98.2s so video retains its +1.8s offset instead
	// of pulling audio 1.8s ahead of video.
	minTimes := map[uint32]uint64{
		1: 100 * 90000,     // 9,000,000 (100.0s)
		2: 98*48000 + 9600, // 4,713,600 (98.2s)
	}
	timescales := map[uint32]uint32{
		1: 90000,
		2: 48000,
	}
	aligned := computeAlignedMinTimes(minTimes, timescales)
	videoStart := float64(minTimes[1]-aligned[1]) / float64(timescales[1])
	audioStart := float64(minTimes[2]-aligned[2]) / float64(timescales[2])
	if audioStart < -0.001 || audioStart > 0.001 {
		t.Fatalf("audioStart = %.3fs, want 0.000s", audioStart)
	}
	if videoStart < 1.79 || videoStart > 1.81 {
		t.Fatalf("videoStart = %.3fs, want ~1.800s (offset erased!)", videoStart)
	}

	// Missing timescale falls back safely without panicking or dividing by zero.
	fb := computeAlignedMinTimes(minTimes, map[uint32]uint32{1: 90000})
	if fb[1] != minTimes[1] || fb[2] != minTimes[2] {
		t.Fatalf("missing timescale fallback = %v, want original %v", fb, minTimes)
	}
}
