package processnode

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/teacat/chaturbate-dvr/config"
	"github.com/teacat/chaturbate-dvr/database"
)

// validateShowreelSegments verifies a composite clip's source windows. When
// durationSec > 0, segment ends must not exceed the recording duration by more
// than half a second (allows float rounding).
func validateShowreelSegments(segments []database.ClipSegment, durationSec float64) error {
	if len(segments) == 0 {
		return fmt.Errorf("showreel has no segments")
	}
	total := 0.0
	for i, seg := range segments {
		if seg.StartSec < 0 {
			return fmt.Errorf("segment %d has negative start %.2f", i, seg.StartSec)
		}
		if seg.EndSec <= seg.StartSec {
			return fmt.Errorf("segment %d has invalid range %.2f-%.2f", i, seg.StartSec, seg.EndSec)
		}
		if durationSec > 0 && seg.EndSec > durationSec+0.5 {
			return fmt.Errorf("segment %d ends at %.2fs beyond recording duration %.2fs", i, seg.EndSec, durationSec)
		}
		segDur := seg.EndSec - seg.StartSec
		if segDur > clipMaxDurationSec {
			return fmt.Errorf("segment %d duration %.2fs exceeds %.0fs", i, segDur, clipMaxDurationSec)
		}
		total += segDur
	}
	if total > clipMaxDurationSec+0.01 {
		return fmt.Errorf("showreel total duration %.2fs exceeds %.0fs max", total, clipMaxDurationSec)
	}
	return nil
}

func encodeShowreelSegment(ctx context.Context, source, headers string, startSec, durationSec float64, maxWidth, crf, audioKbps int, outPath string) error {
	args := []string{"-hide_banner", "-nostdin", "-y", "-ss", formatClipTimestamp(startSec)}
	if strings.TrimSpace(headers) != "" {
		args = append(args, "-headers", headers)
	}
	args = append(args,
		"-i", source,
		"-t", formatClipTimestamp(durationSec),
		"-vf", fmt.Sprintf("scale='min(%d,iw)':-2", maxWidth),
		"-c:v", "libx264", "-preset", "veryfast", "-crf", strconv.Itoa(crf),
		"-pix_fmt", "yuv420p",
		"-c:a", "aac", "-b:a", fmt.Sprintf("%dk", audioKbps), "-ac", "2",
		"-movflags", "+faststart",
		outPath,
	)
	cmd := config.FFmpegCommandContext(ctx, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg showreel segment %s: %w: %s", filepath.Base(outPath), err, tailString(stderr.String(), 400))
	}
	if st, err := os.Stat(outPath); err != nil || st.Size() == 0 {
		if err != nil {
			return fmt.Errorf("showreel segment missing: %w", err)
		}
		return fmt.Errorf("showreel segment is empty")
	}
	return nil
}

func escapeConcatPath(path string) string {
	p := filepath.ToSlash(path)
	p = strings.ReplaceAll(p, "'", "'\\''")
	return p
}

func concatShowreelSegments(ctx context.Context, segmentPaths []string, listPath, outMP4 string) error {
	var b strings.Builder
	for _, p := range segmentPaths {
		abs, err := filepath.Abs(p)
		if err != nil {
			abs = p
		}
		b.WriteString("file '")
		b.WriteString(escapeConcatPath(abs))
		b.WriteString("'\n")
	}
	if err := os.WriteFile(listPath, []byte(b.String()), 0o600); err != nil {
		return fmt.Errorf("write concat list: %w", err)
	}
	cmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-nostdin", "-y",
		"-f", "concat", "-safe", "0",
		"-i", listPath,
		"-c", "copy",
		"-movflags", "+faststart",
		outMP4,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg showreel concat: %w: %s", err, tailString(stderr.String(), 400))
	}
	return nil
}

func encodeShowreelAttempt(
	ctx context.Context,
	source, headers string,
	segments []database.ClipSegment,
	maxWidth, crf, audioKbps int,
	tmpDir, outMP4 string,
) (int64, error) {
	segmentPaths := make([]string, 0, len(segments))
	for i, seg := range segments {
		segPath := filepath.Join(tmpDir, fmt.Sprintf("seg-%03d.mp4", i))
		if err := encodeShowreelSegment(ctx, source, headers, seg.StartSec, seg.EndSec-seg.StartSec, maxWidth, crf, audioKbps, segPath); err != nil {
			return 0, err
		}
		segmentPaths = append(segmentPaths, segPath)
	}
	listPath := filepath.Join(tmpDir, "concat.txt")
	if err := concatShowreelSegments(ctx, segmentPaths, listPath, outMP4); err != nil {
		return 0, err
	}
	st, err := os.Stat(outMP4)
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}

// cutShowreelClip cuts each source window, concatenates them into one MP4 and
// enforces the same 720p -> 480p retry, 20 MB ceiling and poster rules as
// cutClip.
func cutShowreelClip(ctx context.Context, source string, segments []database.ClipSegment, outMP4, outJPG string) (int64, error) {
	return cutShowreelClipWithHeaders(ctx, source, "", segments, outMP4, outJPG)
}

func cutShowreelClipWithHeaders(ctx context.Context, source, headers string, segments []database.ClipSegment, outMP4, outJPG string) (int64, error) {
	if strings.TrimSpace(source) == "" {
		return 0, fmt.Errorf("showreel source is required")
	}
	if err := validateShowreelSegments(segments, 0); err != nil {
		return 0, err
	}
	tmpDir, err := os.MkdirTemp("", "showreel-*")
	if err != nil {
		return 0, fmt.Errorf("mkdir showreel temp: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	size, err := encodeShowreelAttempt(ctx, source, headers, segments, 1280, 25, 96, tmpDir, outMP4)
	if err != nil {
		return 0, err
	}
	if size > clipMaxBytes {
		size, err = encodeShowreelAttempt(ctx, source, headers, segments, 854, 28, 64, tmpDir, outMP4)
		if err != nil {
			return 0, err
		}
	}
	if size < clipMinBytes {
		return 0, fmt.Errorf("showreel too small (%d bytes)", size)
	}
	if size > clipMaxBytes {
		return 0, fmt.Errorf("showreel exceeds 20 MB cap (%d bytes)", size)
	}

	total := showreelTotalDuration(segments)
	posterAt := total / 2
	if posterAt > 5 {
		posterAt = 5
	}
	if posterAt < 0 {
		posterAt = 0
	}
	posterCmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-nostdin", "-y",
		"-ss", formatClipTimestamp(posterAt),
		"-i", outMP4,
		"-frames:v", "1", "-update", "1", "-q:v", "4",
		outJPG,
	)
	_ = posterCmd.Run()
	return size, nil
}
