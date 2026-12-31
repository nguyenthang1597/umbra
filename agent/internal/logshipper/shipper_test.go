package logshipper

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"connectrpc.com/connect"

	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

func TestShipperMasksBatchesAndRetriesIdempotently(t *testing.T) {
	var mu sync.Mutex
	var received []*runnerv1.AppendLogRequest
	failedOnce := false

	shipper := New("job-1", 1, []string{"top-secret-token"}, func(
		_ context.Context,
		req *connect.Request[runnerv1.AppendLogRequest],
	) (*connect.Response[runnerv1.AppendLogResponse], error) {
		mu.Lock()
		defer mu.Unlock()
		if !failedOnce {
			failedOnce = true
			return nil, errors.New("transient network blip")
		}
		received = append(received, req.Msg)
		return connect.NewResponse(&runnerv1.AppendLogResponse{
			Action:        runnerv1.LeaseAction_LEASE_ACTION_CONTINUE,
			AcceptedBytes: uint64(len(req.Msg.Data)),
		}), nil
	}, nil)

	shipper.SetStep("build")
	w := shipper.Writer()
	payload := strings.Repeat("hello top-secret-token\n", 2500)
	if _, err := w.Write([]byte(payload)); err != nil {
		t.Fatal(err)
	}
	if err := shipper.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(received) < 2 {
		t.Fatalf("expected batched chunks, got %d", len(received))
	}
	var combined strings.Builder
	for idx, chunk := range received {
		if chunk.Seq != uint64(idx+1) {
			t.Fatalf("expected monotonic seq %d, got %d", idx+1, chunk.Seq)
		}
		if len(chunk.Data) > MaxChunkBytes {
			t.Fatalf("chunk %d exceeded MaxChunkBytes: %d", idx+1, len(chunk.Data))
		}
		combined.Write(chunk.Data)
	}
	out := combined.String()
	if strings.Contains(out, "top-secret-token") {
		t.Fatal("secret leaked in shipped logs")
	}
	if !strings.Contains(out, "[MASKED]") {
		t.Fatal("expected [MASKED] marker in shipped logs")
	}
}
