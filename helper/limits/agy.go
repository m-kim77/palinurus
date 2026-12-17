package limits

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// maxAgyOutput bounds what ParseAgyUsage will look at. Real output is under 1 KB.
const maxAgyOutput = 1 << 20

// maxAgyBuckets bounds how many buckets are read. Real output has one.
const maxAgyBuckets = 8

// agyWindows are the window names that are passed on. A bucket with any other
// window name is dropped. "weekly" is what agy prints today; the others are
// the names a Codex-style 5-hour limit or a shorter/longer cycle would take.
var agyWindows = map[string]bool{"5h": true, "daily": true, "weekly": true, "monthly": true}

var agyPercentRe = regexp.MustCompile(`^\d{1,3}(\.\d+)?$`)

// ParseAgyUsage reads the output of `agy usage` (verified against agy as of
// 2026-12). It takes either form:
//
//   - `agy usage --json` or `--output-format stream-json`, which carry
//     command.data.groups[].buckets[] with window, remaining_fraction (0..1)
//     and reset_time (RFC 3339). Preferred: exact and names the window.
//   - the plain text, one tab-separated line per bucket:
//     "<group>\t<name> Limit Remaining\t70%\t2026-12-20T06:14:53Z"
//
// agy reports what is left; the result is the used share (100 - remaining).
// Several model groups, or two buckets for the same window, give ErrAmbiguous
// because the result has no way to say which is which. Text whose bucket name
// is not "<Word> Limit Remaining" or "<Word> Limit Used" is rejected. Buckets
// whose window is not a known name (5h, daily, weekly, monthly) are dropped,
// and more than 8 buckets is an error.
func ParseAgyUsage(out []byte) ([]Limit, error) {
	if len(out) > maxAgyOutput {
		return nil, malformed("output is too large")
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return nil, ErrNoLimits
	}
	if trimmed[0] == '{' {
		return parseAgyJSON(trimmed)
	}
	return parseAgyText(strings.Trim(string(out), "\r\n"))
}

type agyBucket struct {
	group  string
	window string
	used   float64
	reset  *time.Time
}

type agyEnvelope struct {
	Command *struct {
		Name string `json:"name"`
		Data *struct {
			Groups []struct {
				Name    string `json:"name"`
				Buckets []struct {
					Window            *string  `json:"window"`
					RemainingFraction *float64 `json:"remaining_fraction"`
					ResetTime         *string  `json:"reset_time"`
				} `json:"buckets"`
			} `json:"groups"`
		} `json:"data"`
	} `json:"command"`
}

func parseAgyJSON(b []byte) ([]Limit, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	for {
		var env agyEnvelope
		err := dec.Decode(&env)
		if errors.Is(err, io.EOF) {
			return nil, malformed("no usage data in output")
		}
		if err != nil {
			return nil, malformed("output is not valid JSON")
		}
		if env.Command == nil || env.Command.Name != "usage" || env.Command.Data == nil {
			continue
		}
		var bs []agyBucket
		dropped := 0
		for _, g := range env.Command.Data.Groups {
			for _, bk := range g.Buckets {
				if len(bs)+dropped >= maxAgyBuckets {
					return nil, malformed("too many buckets")
				}
				if bk.Window == nil {
					return nil, malformed("bucket is missing window")
				}
				win := strings.ToLower(*bk.Window)
				if !agyWindows[win] {
					dropped++
					continue
				}
				if bk.RemainingFraction == nil {
					return nil, malformed("bucket is missing remaining_fraction")
				}
				f := *bk.RemainingFraction
				if math.IsNaN(f) || f < 0 || f > 1 {
					return nil, malformed("remaining_fraction is out of range")
				}
				b := agyBucket{group: g.Name, window: win, used: usedFromRemaining(f * 100)}
				if bk.ResetTime != nil && *bk.ResetTime != "" {
					t, err := parseAgyTime(*bk.ResetTime)
					if err != nil {
						return nil, err
					}
					b.reset = &t
				}
				bs = append(bs, b)
			}
		}
		return agyResult(bs)
	}
}

func parseAgyText(s string) ([]Limit, error) {
	var bs []agyBucket
	lines := 0
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		if lines++; lines > maxAgyBuckets {
			return nil, malformed("too many buckets")
		}
		cols := strings.Split(line, "\t")
		if len(cols) != 4 {
			return nil, malformed("line does not have 4 columns")
		}
		name := strings.Fields(cols[1])
		if len(name) != 3 || !strings.EqualFold(name[1], "limit") {
			return nil, malformed("bucket name is not recognised")
		}
		win := strings.ToLower(name[0])
		var remaining bool
		switch strings.ToLower(name[2]) {
		case "remaining":
			remaining = true
		case "used":
		default:
			return nil, malformed("bucket name is not recognised")
		}
		pct, ok := strings.CutSuffix(strings.TrimSpace(cols[2]), "%")
		if !ok || !agyPercentRe.MatchString(pct) {
			return nil, malformed("percent column is not a plain percentage")
		}
		p, err := strconv.ParseFloat(pct, 64)
		if err != nil || !validPercent(p) {
			return nil, malformed("percent is out of range")
		}
		if !agyWindows[win] {
			continue
		}
		if remaining {
			p = usedFromRemaining(p)
		}
		b := agyBucket{group: strings.TrimSpace(cols[0]), window: win, used: p}
		if ts := strings.TrimSpace(cols[3]); ts != "" {
			t, err := parseAgyTime(ts)
			if err != nil {
				return nil, err
			}
			b.reset = &t
		}
		bs = append(bs, b)
	}
	return agyResult(bs)
}

func agyResult(bs []agyBucket) ([]Limit, error) {
	if len(bs) == 0 {
		return nil, ErrNoLimits
	}
	out := make([]Limit, 0, len(bs))
	seen := make(map[string]bool, len(bs))
	for _, b := range bs {
		if b.group != bs[0].group || seen[b.window] {
			return nil, ErrAmbiguous
		}
		seen[b.window] = true
		out = append(out, Limit{Window: b.window, UsedPercent: b.used, ResetsAt: b.reset})
	}
	return out, nil
}

func usedFromRemaining(remainingPercent float64) float64 {
	u := 100 - remainingPercent
	if u <= 0 {
		return 0
	}
	if u > 100 {
		return 100
	}
	return u
}

func parseAgyTime(s string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil || t.Unix() < 1 || t.Unix() > maxEpoch {
		return time.Time{}, malformed("reset time is not valid")
	}
	return t.UTC(), nil
}
