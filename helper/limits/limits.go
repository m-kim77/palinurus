// Package limits turns the remaining-limit data that AI CLIs record or print
// into a small list of {window, used percent, reset time}.
//
// The parsers only extract numbers and times. They never return paths, account
// ids, plan names, model names or any raw text, and their errors never quote
// the input. Input that is broken, partial or in a shape we do not know gives
// no limits and an error; nothing is guessed or filled in.
package limits

import (
	"errors"
	"fmt"
	"math"
	"time"
)

var (
	// ErrNoLimits means the input was understood but holds no limit data.
	ErrNoLimits = errors.New("limits: no limit data")
	// ErrMalformed means the input is broken, partial or not a known shape.
	ErrMalformed = errors.New("limits: malformed input")
	// ErrAmbiguous means the data cannot be told apart without guessing, for
	// example two buckets for the same window, or several model groups.
	ErrAmbiguous = errors.New("limits: ambiguous input")
	// ErrNotLimitLine is returned by ParseCodexLine for a line that is valid
	// but is not a limit event (almost every line of a Codex session log).
	ErrNotLimitLine = errors.New("limits: not a limit line")
)

// Limit is one limit window of a CLI account.
type Limit struct {
	// Window is the window length: "5h", "weekly", or a length like "90m".
	Window string `json:"window"`
	// UsedPercent is 0..100. It is not rounded; callers round for display.
	UsedPercent float64 `json:"usedPercent"`
	// ResetsAt is when the window resets (UTC), or nil when not reported.
	ResetsAt *time.Time `json:"resetsAt,omitempty"`
}

// Expired reports whether the window was already due to reset at now, which
// means UsedPercent is out of date.
func (l Limit) Expired(now time.Time) bool {
	return l.ResetsAt != nil && !now.Before(*l.ResetsAt)
}

func malformed(what string) error {
	return fmt.Errorf("%w: %s", ErrMalformed, what)
}

func validPercent(p float64) bool {
	return !math.IsNaN(p) && !math.IsInf(p, 0) && p >= 0 && p <= 100
}

// maxEpoch is year 3000 in Unix seconds. Larger values are rejected so that a
// millisecond timestamp is never read as seconds.
const maxEpoch = 32503680000

// windowName names a window length in minutes.
func windowName(minutes int64) string {
	switch {
	case minutes%10080 == 0 && minutes/10080 == 1:
		return "weekly"
	case minutes%1440 == 0:
		return fmt.Sprintf("%dd", minutes/1440)
	case minutes%60 == 0:
		return fmt.Sprintf("%dh", minutes/60)
	default:
		return fmt.Sprintf("%dm", minutes)
	}
}

// normPercent turns a negative zero into 0, so it never prints as "-0".
func normPercent(p float64) float64 {
	if p == 0 {
		return 0
	}
	return p
}
