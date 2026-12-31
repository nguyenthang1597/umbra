package spot

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestWatcherDetectsIMDSv2SpotNotice(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest/api/token":
			if r.Method != http.MethodPut {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			_, _ = w.Write([]byte("imds-token-123"))
		case "/latest/meta-data/spot/instance-action":
			if r.Header.Get("X-aws-ec2-metadata-token") != "imds-token-123" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if calls.Add(1) < 2 {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"action":"terminate","time":"2026-12-31T23:59:59Z"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	got := make(chan Notice, 1)
	w := &Watcher{IMDSURL: srv.URL, Interval: 20 * time.Millisecond}
	go w.Watch(ctx, func(n Notice) { got <- n })

	select {
	case notice := <-got:
		if notice.Action != "terminate" {
			t.Fatalf("unexpected action: %+v", notice)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for spot notice")
	}
}
