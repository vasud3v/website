package processnode

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestWaitWorkersWithGraceExitsPromptlyWhenWorkersFinish(t *testing.T) {
	orig := shutdownGrace
	shutdownGrace = 500 * time.Millisecond
	defer func() { shutdownGrace = orig }()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-ctx.Done()
	}()
	cancel()

	if ok := waitWorkersWithGrace(ctx, &wg, nil, "test-node"); !ok {
		t.Fatal("expected clean worker exit before grace timeout")
	}
}

func TestWaitWorkersWithGraceBoundsStuckWorker(t *testing.T) {
	orig := shutdownGrace
	shutdownGrace = 100 * time.Millisecond
	defer func() { shutdownGrace = orig }()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	release := make(chan struct{})
	defer close(release)

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-release
	}()
	cancel()

	start := time.Now()
	ok := waitWorkersWithGrace(ctx, &wg, nil, "test-node")
	elapsed := time.Since(start)
	if ok {
		t.Fatal("expected grace timeout when worker stays stuck")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected bounded return near grace window, took %s", elapsed)
	}
}
