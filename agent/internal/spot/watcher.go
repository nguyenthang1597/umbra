package spot

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

// ErrInterrupted indicates EC2 IMDS reported a Spot interruption notice.
var ErrInterrupted = errors.New("ec2 spot interruption notice received")

// Notice describes an EC2 Spot instance-action interruption payload.
type Notice struct {
	Action string `json:"action"`
	Time   string `json:"time"`
}

// Watcher polls EC2 IMDSv2 for Spot interruption notices.
type Watcher struct {
	IMDSURL  string
	Interval time.Duration
	Client   *http.Client
}

// Watch polls until a Spot interruption notice arrives or ctx is canceled.
func (w *Watcher) Watch(ctx context.Context, onInterrupt func(Notice)) {
	interval := w.Interval
	if interval <= 0 {
		interval = 5 * time.Second
	}
	client := w.Client
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Second}
	}
	base := strings.TrimRight(w.IMDSURL, "/")

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		if notice, ok := checkOnce(ctx, client, base); ok {
			onInterrupt(notice)
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func checkOnce(ctx context.Context, client *http.Client, base string) (Notice, bool) {
	token, err := fetchIMDSv2Token(ctx, client, base)
	if err != nil {
		return Notice{}, false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/latest/meta-data/spot/instance-action", nil)
	if err != nil {
		return Notice{}, false
	}
	req.Header.Set("X-aws-ec2-metadata-token", token)
	resp, err := client.Do(req)
	if err != nil {
		return Notice{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Notice{}, false
	}
	var notice Notice
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&notice); err != nil {
		notice.Action = "terminate"
	}
	return notice, true
}

func fetchIMDSv2Token(ctx context.Context, client *http.Client, base string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, base+"/latest/api/token", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-aws-ec2-metadata-token-ttl-seconds", "21600")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", errors.New("imds token request failed")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1024))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(body)), nil
}
