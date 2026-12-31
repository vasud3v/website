// clipworker claims queued rows from public.clip_jobs, cuts the requested
// clip from the source recording's playback mirror, uploads it to the clip
// mirrors and marks the clip ready. Failures are retried with backoff by
// updating the job row.
package main

import (
	"bufio"
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/processnode"
)

// loadDotEnv mirrors main.go's loader: uploader credentials (ANONDROP_KEYS,
// CATBOX_PROXY_URL, MEWPOCKET_*, FileDitch) live in backend/.env written by the
// workflow's Config step, while the clipworker step itself only passes the
// Supabase credentials. Existing process env always wins.
func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		if exe, exeErr := os.Executable(); exeErr == nil {
			if f2, err2 := os.Open(filepath.Join(filepath.Dir(exe), path)); err2 == nil {
				f = f2
				err = nil
			}
		}
		if err != nil {
			return
		}
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		line := strings.TrimSpace(s.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		k := strings.TrimSpace(parts[0])
		v := strings.Trim(strings.TrimSpace(parts[1]), `"'`)
		if os.Getenv(k) == "" {
			os.Setenv(k, v)
		}
	}
}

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
	loadDotEnv(".env")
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
