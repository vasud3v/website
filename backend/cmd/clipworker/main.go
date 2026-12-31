// clipworker claims queued rows from public.clip_jobs, cuts the requested
// clip from the source recording's playback mirror, uploads it to the clip
// mirrors and marks the clip ready. Failures are retried with backoff by
// updating the job row.
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/processnode"
)

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func main() {
	url := envOr("SUPABASE_URL", "")
	key := envOr("SUPABASE_SERVICE_ROLE_KEY", "")
	if url == "" || key == "" {
		log.Fatal("clipworker: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")
	}
	workerID := envOr("CLIP_WORKER_ID", fmt.Sprintf("%s-%d", envOr("HOSTNAME", "clipworker"), os.Getpid()))
	poll := time.Duration(envInt("CLIP_WORKER_POLL_SECONDS", 10)) * time.Second
	if poll < time.Second {
		poll = time.Second
	}
	once := envOr("CLIP_WORKER_ONCE", "") == "1"

	client := database.NewClient(strings.TrimRight(url, "/"), key)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logf := func(format string, args ...any) { log.Printf(format, args...) }
	warnf := func(format string, args ...any) { log.Printf("[WARN] "+format, args...) }

	for {
		processed, err := processnode.RunClipWorkerOnce(ctx, client, workerID, logf, warnf)
		if err != nil {
			warnf("clipworker: job failed (recorded for retry): %v", err)
		}
		if once {
			return
		}
		if !processed {
			select {
			case <-ctx.Done():
				log.Printf("clipworker: stopped cleanly")
				return
			case <-time.After(poll):
			}
			continue
		}
		// Drain the queue quickly while work is available.
		select {
		case <-ctx.Done():
			log.Printf("clipworker: stopped cleanly")
			return
		default:
		}
	}
}
