package processnode

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/config"
)

const (
	clipMaxDurationSec = 120.0
	clipMaxBytes       = 20 * 1024 * 1024
	clipMinBytes       = 50 * 1024
)

func formatClipTimestamp(sec float64) string {
	if sec < 0 {
		sec = 0
	}
	return strconv.FormatFloat(sec, 'f', 3, 64)
}

// cutClip encodes an arbitrary clip from a local path or HTTP(S) source.
// It preserves the existing highlight safety envelope: 720p CRF 25 primary
// encode, 480p CRF 28 retry when >20 MB, hard 20 MB ceiling and a JPEG poster.
func cutClip(ctx context.Context, source string, startSec, durationSec float64, outMP4, outJPG string) (int64, error) {
	return cutClipWithHeaders(ctx, source, "", startSec, durationSec, outMP4, outJPG)
}

// cutClipWithHeaders is cutClip with optional ffmpeg HTTP input headers (for
// example a Referer required by a resolved archive host).
func cutClipWithHeaders(ctx context.Context, source, headers string, startSec, durationSec float64, outMP4, outJPG string) (int64, error) {
	if durationSec <= 0 {
		return 0, fmt.Errorf("clip duration must be positive")
	}
	if durationSec > clipMaxDurationSec {
		return 0, fmt.Errorf("clip duration %.2fs exceeds %.0fs max", durationSec, clipMaxDurationSec)
	}
	if startSec < 0 {
		startSec = 0
	}

	encode := func(maxWidth, crf, audioKbps int) (int64, error) {
		vf := fmt.Sprintf("scale='min(%d,iw)':-2", maxWidth)
		args := []string{"-hide_banner", "-nostdin", "-y", "-ss", formatClipTimestamp(startSec)}
		if strings.TrimSpace(headers) != "" {
			args = append(args, "-headers", headers)
		}
		args = append(args,
			"-i", source,
			"-t", formatClipTimestamp(durationSec),
			"-vf", vf,
			"-c:v", "libx264", "-preset", "veryfast", "-crf", strconv.Itoa(crf),
			"-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", fmt.Sprintf("%dk", audioKbps), "-ac", "2",
			"-movflags", "+faststart",
			outMP4,
		)
		cmd := config.FFmpegCommandContext(ctx, args...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			return 0, fmt.Errorf("ffmpeg clip encode: %w: %s", err, summarizeFFmpegStderr(stderr.String(), 800))
		}
		st, err := os.Stat(outMP4)
		if err != nil {
			return 0, err
		}
		return st.Size(), nil
	}

	size, err := encode(1280, 25, 96)
	if err != nil {
		return 0, err
	}
	if size > clipMaxBytes {
		size, err = encode(854, 28, 64)
		if err != nil {
			return 0, err
		}
	}
	if size < clipMinBytes {
		return 0, fmt.Errorf("clip too small (%d bytes)", size)
	}
	if size > clipMaxBytes {
		return 0, fmt.Errorf("clip exceeds 20 MB cap (%d bytes)", size)
	}

	// Grab the poster from the already-encoded local MP4 rather than seeking
	// the remote source a second time. That avoids a second network round-trip
	// (which often failed after the encode consumed most of the job timeout)
	// and works for hosts whose remote range seeks are flaky.
	posterOffset := durationSec / 2
	if posterOffset > 5 {
		posterOffset = 5
	}
	posterCmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-nostdin", "-y",
		"-ss", formatClipTimestamp(posterOffset),
		"-i", outMP4,
		"-frames:v", "1", "-update", "1", "-q:v", "4",
		outJPG,
	)
	_ = posterCmd.Run()

	return size, nil
}

func tailString(s string, max int) string {
	s = trimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[len(s)-max:]
}

// summarizeFFmpegStderr keeps the diagnostic lines from an ffmpeg failure.
// ffmpeg writes huge progress update lines (frame=... speed=... time=...) and
// metadata dumps to stderr; taking only the tail often discards the actual
// root cause (e.g. "Error opening input: I/O error") behind progress output.
func summarizeFFmpegStderr(raw string, max int) string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	lines := strings.Split(raw, "\n")
	var picked []string
	seen := make(map[string]bool)
	push := func(s string) {
		if s == "" || seen[s] {
			return
		}
		if len(picked) >= 10 {
			return
		}
		seen[s] = true
		picked = append(picked, s)
	}
	for _, line := range lines {
		s := trimSpace(line)
		if s == "" {
			continue
		}
		low := strings.ToLower(s)
		if strings.HasPrefix(s, "frame=") || strings.HasPrefix(s, "size=") ||
			strings.Contains(low, "speed=") || strings.Contains(low, "bitrate=") ||
			strings.Contains(low, "q=") && strings.Contains(low, "size=") ||
			strings.HasPrefix(low, "metadata:") || strings.HasPrefix(low, "  stream") ||
			strings.Contains(low, "handler_name") || strings.Contains(low, "encoder") {
			continue
		}
		if strings.Contains(low, "error") || strings.Contains(low, "invalid") ||
			strings.Contains(low, "failed") || strings.Contains(low, "no such") ||
			strings.Contains(low, "denied") || strings.Contains(low, "unsupported") ||
			strings.Contains(low, "not found") || strings.Contains(low, "forbidden") ||
			strings.Contains(low, "timed out") || strings.Contains(low, "connection") ||
			strings.Contains(low, "moov atom") || strings.Contains(low, "could not") ||
			strings.Contains(low, "unable") || strings.Contains(low, "protocol") ||
			strings.Contains(low, "server returned") || strings.Contains(low, "header") {
			push(s)
		}
	}
	if len(picked) == 0 {
		// No keyword matched: fall back to non-progress lines, newest last.
		for _, line := range lines {
			s := trimSpace(line)
			if s == "" || strings.HasPrefix(s, "frame=") || strings.Contains(s, "speed=") {
				continue
			}
			push(s)
		}
	}
	if len(picked) == 0 {
		return tailString(raw, max)
	}
	out := strings.Join(picked, " | ")
	if len(out) > max {
		out = out[len(out)-max:]
	}
	return out
}

func trimSpace(s string) string {
	start := 0
	for start < len(s) && (s[start] == ' ' || s[start] == '\n' || s[start] == '\r' || s[start] == '\t') {
		start++
	}
	end := len(s)
	for end > start && (s[end-1] == ' ' || s[end-1] == '\n' || s[end-1] == '\r' || s[end-1] == '\t') {
		end--
	}
	return s[start:end]
}

// clipRetryDelay returns exponential backoff for a failed attempt.
func clipRetryDelay(attempt int) time.Duration {
	if attempt <= 1 {
		return 2 * time.Minute
	}
	d := time.Duration(attempt) * 5 * time.Minute
	if d > 30*time.Minute {
		d = 30 * time.Minute
	}
	return d
}
