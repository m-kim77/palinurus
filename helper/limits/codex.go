package limits

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"sort"
	"sync"
	"time"
)

// maxCodexLine bounds how much of one log line is kept. Limit events are about
// 1 KB; longer lines (tool output, file contents) are skipped, never parsed.
const maxCodexLine = 1 << 20

var rateLimitsKey = []byte(`"rate_limits"`)

// Shape of a Codex session log line (verified against codex-cli 0.178):
//
//	{"type":"event_msg","payload":{"type":"token_count","info":{...},
//	  "rate_limits":{"limit_id":"codex",
//	    "primary":{"used_percent":12.0,"window_minutes":300,"resets_at":1797522692},
//	    "secondary":{"used_percent":91.0,"window_minutes":10080,"resets_at":1797653509},
//	    ...}}}
//
// Either window can be null (accounts with one window put it in "primary"),
// and other limit_ids (such as "premium") carry no window data. Only the
// fields below are decoded; the rest of the line is never kept.
type codexLine struct {
	Type    string `json:"type"`
	Payload *struct {
		Type       string           `json:"type"`
		RateLimits *json.RawMessage `json:"rate_limits"`
	} `json:"payload"`
}

type codexLimits struct {
	LimitID   *string      `json:"limit_id"`
	Primary   *codexWindow `json:"primary"`
	Secondary *codexWindow `json:"secondary"`
}

type codexWindow struct {
	UsedPercent   *float64 `json:"used_percent"`
	WindowMinutes *float64 `json:"window_minutes"`
	ResetsAt      *float64 `json:"resets_at"`
}

// ParseCodexLine reads one line of a Codex session log (or JSON event stream).
//
// It returns ErrNotLimitLine for any line that is not a token_count event with
// rate_limits for the main "codex" limit (including a rate_limits of null, or
// text that merely mentions rate_limits). A limit line that is broken, or has
// a window that cannot be read exactly, gives ErrMalformed or ErrAmbiguous and
// no limits, not a partial list. Windows come out shortest first.
func ParseCodexLine(line []byte) ([]Limit, error) {
	if !bytes.Contains(line, rateLimitsKey) {
		return nil, ErrNotLimitLine
	}
	var l codexLine
	if err := json.Unmarshal(line, &l); err != nil {
		return nil, malformed("line is not valid JSON")
	}
	if l.Type != "event_msg" || l.Payload == nil || l.Payload.Type != "token_count" ||
		l.Payload.RateLimits == nil || bytes.Equal(bytes.TrimSpace(*l.Payload.RateLimits), []byte("null")) {
		return nil, ErrNotLimitLine
	}
	var rl codexLimits
	if err := json.Unmarshal(*l.Payload.RateLimits, &rl); err != nil {
		return nil, malformed("rate_limits has an unexpected shape")
	}
	if rl.LimitID == nil || *rl.LimitID != "codex" {
		return nil, ErrNotLimitLine
	}

	type item struct {
		minutes int64
		limit   Limit
	}
	var items []item
	for _, w := range []*codexWindow{rl.Primary, rl.Secondary} {
		if w == nil {
			continue
		}
		minutes, lim, err := w.limit()
		if err != nil {
			return nil, err
		}
		for _, it := range items {
			if it.minutes == minutes {
				return nil, ErrAmbiguous
			}
		}
		items = append(items, item{minutes, lim})
	}
	if len(items) == 0 {
		return nil, ErrNoLimits
	}
	sort.Slice(items, func(i, j int) bool { return items[i].minutes < items[j].minutes })
	out := make([]Limit, len(items))
	for i, it := range items {
		out[i] = it.limit
	}
	return out, nil
}

func (w *codexWindow) limit() (int64, Limit, error) {
	if w.UsedPercent == nil || w.WindowMinutes == nil {
		return 0, Limit{}, malformed("window is missing used_percent or window_minutes")
	}
	if !validPercent(*w.UsedPercent) {
		return 0, Limit{}, malformed("used_percent is out of range")
	}
	m := *w.WindowMinutes
	if m != math.Trunc(m) || m < 1 || m > 60*24*366 {
		return 0, Limit{}, malformed("window_minutes is out of range")
	}
	minutes := int64(m)
	lim := Limit{Window: windowName(minutes), UsedPercent: normPercent(*w.UsedPercent)}
	if w.ResetsAt != nil {
		r := *w.ResetsAt
		if r != math.Trunc(r) || r < 1 || r > maxEpoch {
			return 0, Limit{}, malformed("resets_at is out of range")
		}
		t := time.Unix(int64(r), 0).UTC()
		lim.ResetsAt = &t
	}
	return minutes, lim, nil
}

// CodexWatcher follows a stream of Codex JSON lines and keeps the latest good
// limits. A broken limit line is ignored and never replaces a good value; only
// when no good value has been seen does Latest report the error.
//
// Latest and Feed are safe to call from several goroutines. Watch calls are
// serialised. A half-written last line is kept between Watch calls, so a
// growing file can be followed by calling Watch again on the new bytes.
type CodexWatcher struct {
	mu     sync.Mutex
	limits []Limit
	err    error // last rejected limit line, only reported while limits is nil

	watchMu  sync.Mutex
	pending  []byte // unfinished line carried over to the next Watch call
	skipping bool   // inside an over-long line, dropping bytes up to its newline
}

// Feed handles one complete line and reports whether what Latest returns
// changed. Lines that are not limit lines, and broken limit lines after a good
// one, never change it.
func (w *CodexWatcher) Feed(line []byte) bool {
	got, err := ParseCodexLine(line)
	if errors.Is(err, ErrNotLimitLine) {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err != nil {
		changed := w.limits == nil && (w.err == nil || w.err.Error() != err.Error())
		w.err = err
		return changed
	}
	changed := w.limits == nil || !sameLimits(w.limits, got)
	w.limits, w.err = got, nil
	return changed
}

// Latest returns the limits from the most recent good limit line. With none
// yet it returns nil and either the error of the last broken limit line or
// ErrNoLimits.
func (w *CodexWatcher) Latest() ([]Limit, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.limits == nil {
		if w.err != nil {
			return nil, w.err
		}
		return nil, ErrNoLimits
	}
	return append([]Limit(nil), w.limits...), nil
}

// Watch reads r line by line until it ends or fails, calling onChange (if not
// nil) with the new state each time it changes; onChange may call Latest. At
// EOF a last line without a newline is kept for the next Watch call unless it
// is already valid JSON. Pass the bytes that follow the previous call's
// input. It returns nil at EOF, or the read error. To stop early, close r.
func (w *CodexWatcher) Watch(r io.Reader, onChange func(limits []Limit, err error)) error {
	w.watchMu.Lock()
	defer w.watchMu.Unlock()
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		chunk, err := br.ReadSlice('\n')
		if !w.skipping {
			if len(w.pending)+len(chunk) > maxCodexLine {
				w.skipping, w.pending = true, w.pending[:0]
			} else {
				w.pending = append(w.pending, chunk...)
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		complete := err == nil
		if w.skipping {
			if complete {
				w.skipping = false
			}
		} else if len(w.pending) > 0 {
			line := bytes.TrimRight(w.pending, "\r\n")
			if complete || json.Valid(line) {
				if w.Feed(line) && onChange != nil {
					l, e := w.Latest()
					onChange(l, e)
				}
				w.pending = w.pending[:0]
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

// LatestCodex reads a whole Codex log and returns the latest good limits.
func LatestCodex(r io.Reader) ([]Limit, error) {
	var w CodexWatcher
	if err := w.Watch(r, nil); err != nil {
		return nil, err
	}
	return w.Latest()
}

func sameLimits(a, b []Limit) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Window != b[i].Window || a[i].UsedPercent != b[i].UsedPercent {
			return false
		}
		if (a[i].ResetsAt == nil) != (b[i].ResetsAt == nil) ||
			(a[i].ResetsAt != nil && !a[i].ResetsAt.Equal(*b[i].ResetsAt)) {
			return false
		}
	}
	return true
}
