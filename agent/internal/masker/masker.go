package masker

import (
	"encoding/base64"
	"io"
	"net/url"
	"strings"
)

const Replacement = "[MASKED]"

type node struct {
	next     [256]int
	fail     int
	matchLen int
}

// Automaton is a compiled Aho-Corasick matcher for secret patterns.
type Automaton struct {
	nodes  []node
	maxLen int
}

// ExpandSecrets generates raw, base64, URL-encoded, and per-line variants.
func ExpandSecrets(secrets []string) []string {
	seen := make(map[string]struct{})
	add := func(s string) {
		if len(s) == 0 {
			return
		}
		seen[s] = struct{}{}
	}
	addVariants := func(raw string) {
		if len(raw) == 0 {
			return
		}
		add(raw)
		add(base64.StdEncoding.EncodeToString([]byte(raw)))
		add(base64.RawStdEncoding.EncodeToString([]byte(raw)))
		add(base64.URLEncoding.EncodeToString([]byte(raw)))
		add(base64.RawURLEncoding.EncodeToString([]byte(raw)))
		if q := url.QueryEscape(raw); q != raw {
			add(q)
		}
		if p := url.PathEscape(raw); p != raw {
			add(p)
		}
	}

	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		addVariants(secret)
		if strings.ContainsAny(secret, "\r\n") {
			for _, line := range strings.Split(strings.ReplaceAll(secret, "\r\n", "\n"), "\n") {
				if trimmed := strings.TrimSpace(line); len(trimmed) >= 4 {
					addVariants(trimmed)
				}
			}
		}
	}

	patterns := make([]string, 0, len(seen))
	for p := range seen {
		patterns = append(patterns, p)
	}
	return patterns
}

// Compile builds an Aho-Corasick automaton over all expanded secret variants.
func Compile(secrets []string) *Automaton {
	patterns := ExpandSecrets(secrets)
	a := &Automaton{nodes: make([]node, 1)}
	if len(patterns) == 0 {
		return a
	}

	for _, p := range patterns {
		cur := 0
		for i := 0; i < len(p); i++ {
			b := p[i]
			if a.nodes[cur].next[b] == 0 {
				a.nodes = append(a.nodes, node{})
				a.nodes[cur].next[b] = len(a.nodes) - 1
			}
			cur = a.nodes[cur].next[b]
		}
		if len(p) > a.nodes[cur].matchLen {
			a.nodes[cur].matchLen = len(p)
		}
		if len(p) > a.maxLen {
			a.maxLen = len(p)
		}
	}

	// Build BFS failure links and full DFA transitions.
	queue := make([]int, 0, len(a.nodes))
	for c := 0; c < 256; c++ {
		if nxt := a.nodes[0].next[c]; nxt != 0 {
			queue = append(queue, nxt)
		}
	}
	for head := 0; head < len(queue); head++ {
		u := queue[head]
		f := a.nodes[u].fail
		if a.nodes[f].matchLen > a.nodes[u].matchLen {
			a.nodes[u].matchLen = a.nodes[f].matchLen
		}
		for c := 0; c < 256; c++ {
			v := a.nodes[u].next[c]
			if v != 0 {
				a.nodes[v].fail = a.nodes[f].next[c]
				queue = append(queue, v)
			} else {
				a.nodes[u].next[c] = a.nodes[f].next[c]
			}
		}
	}
	return a
}

// MaskBytes masks all secret occurrences in a complete byte slice.
func (a *Automaton) MaskBytes(data []byte) []byte {
	if a == nil || a.maxLen == 0 || len(data) == 0 {
		return data
	}
	type span struct{ start, end int }
	var matches []span
	state := 0
	for i, b := range data {
		state = a.nodes[state].next[b]
		if l := a.nodes[state].matchLen; l > 0 {
			matches = append(matches, span{start: i - l + 1, end: i + 1})
		}
	}
	if len(matches) == 0 {
		return data
	}

	// Merge overlapping/adjacent spans so each secret cluster becomes one [MASKED].
	merged := make([]span, 0, len(matches))
	for _, m := range matches {
		if len(merged) == 0 {
			merged = append(merged, m)
			continue
		}
		// Keep earliest start when a later match encloses an earlier one.
		for len(merged) > 0 && m.start <= merged[len(merged)-1].start {
			if m.end < merged[len(merged)-1].end {
				m.end = merged[len(merged)-1].end
			}
			merged = merged[:len(merged)-1]
		}
		if len(merged) > 0 && m.start < merged[len(merged)-1].end {
			if m.end > merged[len(merged)-1].end {
				merged[len(merged)-1].end = m.end
			}
		} else {
			merged = append(merged, m)
		}
	}

	out := make([]byte, 0, len(data))
	pos := 0
	for _, m := range merged {
		out = append(out, data[pos:m.start]...)
		out = append(out, Replacement...)
		pos = m.end
	}
	out = append(out, data[pos:]...)
	return out
}

// StreamWriter wraps an io.Writer and masks secrets even when split across writes.
type StreamWriter struct {
	dst       io.Writer
	automaton *Automaton
	tail      []byte
}

// NewStreamWriter creates a streaming secret masker writing masked bytes to dst.
func NewStreamWriter(dst io.Writer, secrets []string) *StreamWriter {
	return &StreamWriter{
		dst:       dst,
		automaton: Compile(secrets),
	}
}

// Write masks data across chunk boundaries, holding back at most maxLen-1 bytes.
func (w *StreamWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if w.automaton.maxLen == 0 {
		return w.dst.Write(p)
	}

	buf := make([]byte, 0, len(w.tail)+len(p))
	buf = append(buf, w.tail...)
	buf = append(buf, p...)

	hold := w.automaton.maxLen - 1
	if len(buf) <= hold {
		w.tail = buf
		return len(p), nil
	}

	// Scan the full buffer to ensure a match starting in the emit prefix that
	// extends into the holdback window is not prematurely emitted raw.
	masked := w.automaton.MaskBytes(buf)
	if len(masked) <= hold {
		w.tail = masked
		return len(p), nil
	}

	emitLen := len(masked) - hold
	if _, err := w.dst.Write(masked[:emitLen]); err != nil {
		return 0, err
	}
	w.tail = append([]byte(nil), masked[emitLen:]...)
	return len(p), nil
}

// Flush masks and emits any buffered trailing bytes.
func (w *StreamWriter) Flush() error {
	if len(w.tail) == 0 {
		return nil
	}
	masked := w.automaton.MaskBytes(w.tail)
	w.tail = nil
	_, err := w.dst.Write(masked)
	return err
}
