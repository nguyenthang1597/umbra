package logshipper

import (
	"context"
	"io"
	"sync"
	"time"

	"connectrpc.com/connect"

	"umbra/agent/internal/masker"
	runnerv1 "umbra/agent/internal/proto/runnerv1"
)

const (
	TargetChunkBytes = 16 * 1024
	MaxChunkBytes    = 32 * 1024
	FlushInterval    = 500 * time.Millisecond
)

// AppendLogFunc sends one AppendLog unary RPC.
type AppendLogFunc func(context.Context, *connect.Request[runnerv1.AppendLogRequest]) (*connect.Response[runnerv1.AppendLogResponse], error)

// Shipper masks secrets across chunk boundaries and ships 16–32 KB idempotent chunks.
type Shipper struct {
	jobID     string
	attempt   uint32
	send      AppendLogFunc
	onSignal  func(runnerv1.LeaseAction)
	masker    *masker.StreamWriter

	mu       sync.Mutex
	stepName string
	buf      []byte
	seq      uint64
	closed   bool
	stopped  chan struct{}
	flushErr error
}

// New creates a new Shipper for a single job attempt.
func New(
	jobID string,
	attempt uint32,
	secrets []string,
	send AppendLogFunc,
	onSignal func(runnerv1.LeaseAction),
) *Shipper {
	s := &Shipper{
		jobID:   jobID,
		attempt: attempt,
		send:    send,
		onSignal: onSignal,
		stopped: make(chan struct{}),
	}
	s.masker = masker.NewStreamWriter(&sinkWriter{shipper: s}, secrets)
	go s.periodicFlush()
	return s
}

// SetStep tags subsequent log chunks with the active step name.
func (s *Shipper) SetStep(name string) {
	s.mu.Lock()
	if s.stepName != name && len(s.buf) > 0 {
		chunk := append([]byte(nil), s.buf...)
		prevStep := s.stepName
		s.buf = s.buf[:0]
		s.stepName = name
		s.mu.Unlock()
		_ = s.sendChunk(context.Background(), prevStep, chunk)
		return
	}
	s.stepName = name
	s.mu.Unlock()
}

// Writer returns an io.Writer that masks secrets and buffers chunks for shipping.
func (s *Shipper) Writer() io.Writer {
	return &lockedMaskWriter{shipper: s}
}

type lockedMaskWriter struct {
	shipper *Shipper
	mu      sync.Mutex
}

func (w *lockedMaskWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.shipper.masker.Write(p)
}

type sinkWriter struct {
	shipper *Shipper
}

func (w *sinkWriter) Write(p []byte) (int, error) {
	s := w.shipper
	s.mu.Lock()
	s.buf = append(s.buf, p...)
	var toSend [][]byte
	step := s.stepName
	for len(s.buf) >= TargetChunkBytes {
		n := len(s.buf)
		if n > MaxChunkBytes {
			n = MaxChunkBytes
		}
		chunk := append([]byte(nil), s.buf[:n]...)
		s.buf = append(s.buf[:0], s.buf[n:]...)
		toSend = append(toSend, chunk)
	}
	s.mu.Unlock()

	for _, chunk := range toSend {
		if err := s.sendChunk(context.Background(), step, chunk); err != nil {
			return len(p), nil // Best effort: don't stall container I/O on transient RPC errors.
		}
	}
	return len(p), nil
}

func (s *Shipper) periodicFlush() {
	ticker := time.NewTicker(FlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopped:
			return
		case <-ticker.C:
			_ = s.Flush(context.Background())
		}
	}
}

// Flush ships any buffered bytes immediately.
func (s *Shipper) Flush(ctx context.Context) error {
	s.mu.Lock()
	if len(s.buf) == 0 {
		s.mu.Unlock()
		return nil
	}
	var chunks [][]byte
	step := s.stepName
	for len(s.buf) > 0 {
		n := len(s.buf)
		if n > MaxChunkBytes {
			n = MaxChunkBytes
		}
		chunks = append(chunks, append([]byte(nil), s.buf[:n]...))
		s.buf = append(s.buf[:0], s.buf[n:]...)
	}
	s.mu.Unlock()

	for _, chunk := range chunks {
		if err := s.sendChunk(ctx, step, chunk); err != nil {
			return err
		}
	}
	return nil
}

// Close flushes any masker holdback bytes and buffered log chunks.
func (s *Shipper) Close(ctx context.Context) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.flushErr
	}
	s.closed = true
	close(s.stopped)
	s.mu.Unlock()

	_ = s.masker.Flush()
	err := s.Flush(ctx)
	s.mu.Lock()
	s.flushErr = err
	s.mu.Unlock()
	return err
}

func (s *Shipper) sendChunk(ctx context.Context, stepName string, data []byte) error {
	if len(data) == 0 {
		return nil
	}
	s.mu.Lock()
	s.seq++
	seq := s.seq
	s.mu.Unlock()

	req := connect.NewRequest(&runnerv1.AppendLogRequest{
		JobId:       s.jobID,
		Attempt:     s.attempt,
		Seq:         seq,
		Data:        data,
		StepName:    stepName,
		TimestampMs: time.Now().UnixMilli(),
	})

	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		resp, err := s.send(callCtx, req)
		cancel()
		if err == nil {
			if action := resp.Msg.GetAction(); action == runnerv1.LeaseAction_LEASE_ACTION_CANCEL || action == runnerv1.LeaseAction_LEASE_ACTION_ABORT {
				if s.onSignal != nil {
					s.onSignal(action)
				}
			}
			return nil
		}
		lastErr = err
		time.Sleep(time.Duration(attempt+1) * 150 * time.Millisecond)
	}
	return lastErr
}
