package limits

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"
)

func readTestdata(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func testdataLines(t *testing.T, name string) [][]byte {
	t.Helper()
	return bytes.Split(bytes.TrimRight(readTestdata(t, name), "\n"), []byte("\n"))
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func wantLimit(t *testing.T, got Limit, window string, used float64, reset string) {
	t.Helper()
	if got.Window != window || !near(got.UsedPercent, used) {
		t.Fatalf("got %+v, want window %q used %v", got, window, used)
	}
	if reset == "" {
		if got.ResetsAt != nil {
			t.Fatalf("got reset %v, want nil", got.ResetsAt)
		}
		return
	}
	want, _ := time.Parse(time.RFC3339, reset)
	if got.ResetsAt == nil || !got.ResetsAt.Equal(want) || got.ResetsAt.Location() != time.UTC {
		t.Fatalf("got reset %v, want %v UTC", got.ResetsAt, want)
	}
}

// codexEvent builds a token_count line around a rate_limits JSON value.
func codexEvent(rl string) []byte {
	return []byte(`{"timestamp":"t","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":` + rl + `}}`)
}

func win(used, minutes, resets string) string {
	return fmt.Sprintf(`{"used_percent":%s,"window_minutes":%s,"resets_at":%s}`, used, minutes, resets)
}

func TestCodexRealLines(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	// premium bucket: no windows, other limit id
	if _, err := ParseCodexLine(lines[0]); !errors.Is(err, ErrNotLimitLine) {
		t.Fatalf("premium line: %v", err)
	}
	// primary 5h 100%, secondary weekly 43%
	got, err := ParseCodexLine(lines[1])
	if err != nil || len(got) != 2 {
		t.Fatalf("got %v, %v", got, err)
	}
	wantLimit(t, got[0], "5h", 100, "2026-09-15T11:55:15Z")
	wantLimit(t, got[1], "weekly", 43, "2026-09-20T04:11:49Z")
	// secondary null; the only window is the weekly one, in "primary"
	got, err = ParseCodexLine(lines[2])
	if err != nil || len(got) != 1 {
		t.Fatalf("got %v, %v", got, err)
	}
	wantLimit(t, got[0], "weekly", 0, "2026-05-04T03:12:01Z")
	got, err = ParseCodexLine(lines[3])
	if err != nil || len(got) != 2 {
		t.Fatalf("got %v, %v", got, err)
	}
	wantLimit(t, got[0], "5h", 18, "2026-09-18T15:51:32Z")
	wantLimit(t, got[1], "weekly", 92, "2026-09-20T04:11:49Z")
}

func TestCodexOutputHasNoExtraData(t *testing.T) {
	for _, l := range testdataLines(t, "codex_real_lines.jsonl")[1:] {
		got, err := ParseCodexLine(l)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(got)
		for _, bad := range []string{"testplan", "plus", "codex", "balance", "token", "credits", "premium"} {
			if strings.Contains(string(b), bad) {
				t.Fatalf("output %s leaks %q", b, bad)
			}
		}
	}
}

func TestCodexNotLimitLines(t *testing.T) {
	cases := map[string]string{
		"no key":            `{"type":"event_msg","payload":{"type":"agent_message","message":"hi"}}`,
		"null rate_limits":  string(codexEvent(`null`)),
		"other limit id":    string(codexEvent(`{"limit_id":"premium","primary":` + win("5", "300", "1797522692") + `}`)),
		"no limit id":       string(codexEvent(`{"primary":` + win("5", "300", "1797522692") + `}`)),
		"mentioned in text": `{"type":"response_item","payload":{"type":"message","content":"the \"rate_limits\" field"}}`,
		"wrong event":       `{"type":"response_item","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":` + win("5", "300", "1797522692") + `}}}`,
		"wrong payload":     `{"type":"event_msg","payload":{"type":"exec_command_end","rate_limits":{"limit_id":"codex","primary":` + win("5", "300", "1797522692") + `}}}`,
		"empty":             ``,
	}
	for name, in := range cases {
		got, err := ParseCodexLine([]byte(in))
		if got != nil || !errors.Is(err, ErrNotLimitLine) {
			t.Errorf("%s: got %v, %v", name, got, err)
		}
	}
}

func TestCodexBrokenLines(t *testing.T) {
	ok := win("5", "300", "1797522692")
	cases := map[string]struct {
		in   []byte
		want error
	}{
		"truncated json":        {[]byte(`{"type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","pri`), ErrMalformed},
		"rate_limits string":    {codexEvent(`"codex"`), ErrMalformed},
		"rate_limits array":     {codexEvent(`[1]`), ErrMalformed},
		"limit_id number":       {codexEvent(`{"limit_id":1}`), ErrMalformed},
		"both windows null":     {codexEvent(`{"limit_id":"codex","primary":null,"secondary":null}`), ErrNoLimits},
		"windows absent":        {codexEvent(`{"limit_id":"codex"}`), ErrNoLimits},
		"used as string":        {codexEvent(`{"limit_id":"codex","primary":` + win(`"5"`, "300", "1") + `}`), ErrMalformed},
		"used null":             {codexEvent(`{"limit_id":"codex","primary":` + win("null", "300", "1797522692") + `}`), ErrMalformed},
		"used negative":         {codexEvent(`{"limit_id":"codex","primary":` + win("-0.5", "300", "1797522692") + `}`), ErrMalformed},
		"used over 100":         {codexEvent(`{"limit_id":"codex","primary":` + win("100.01", "300", "1797522692") + `}`), ErrMalformed},
		"used huge":             {codexEvent(`{"limit_id":"codex","primary":` + win("1e999", "300", "1797522692") + `}`), ErrMalformed},
		"minutes missing":       {codexEvent(`{"limit_id":"codex","primary":{"used_percent":5,"resets_at":1797522692}}`), ErrMalformed},
		"minutes zero":          {codexEvent(`{"limit_id":"codex","primary":` + win("5", "0", "1797522692") + `}`), ErrMalformed},
		"minutes fraction":      {codexEvent(`{"limit_id":"codex","primary":` + win("5", "300.5", "1797522692") + `}`), ErrMalformed},
		"minutes huge":          {codexEvent(`{"limit_id":"codex","primary":` + win("5", "99999999", "1797522692") + `}`), ErrMalformed},
		"resets zero":           {codexEvent(`{"limit_id":"codex","primary":` + win("5", "300", "0") + `}`), ErrMalformed},
		"resets negative":       {codexEvent(`{"limit_id":"codex","primary":` + win("5", "300", "-5") + `}`), ErrMalformed},
		"resets milliseconds":   {codexEvent(`{"limit_id":"codex","primary":` + win("5", "300", "1797522692000") + `}`), ErrMalformed},
		"resets fraction":       {codexEvent(`{"limit_id":"codex","primary":` + win("5", "300", "1797522692.5") + `}`), ErrMalformed},
		"resets string":         {codexEvent(`{"limit_id":"codex","primary":` + win("5", "300", `"2026-12-17"`) + `}`), ErrMalformed},
		"same window twice":     {codexEvent(`{"limit_id":"codex","primary":` + ok + `,"secondary":` + ok + `}`), ErrAmbiguous},
		"one good one bad":      {codexEvent(`{"limit_id":"codex","primary":` + ok + `,"secondary":` + win("x", "10080", "1") + `}`), ErrMalformed},
		"one good one bad type": {codexEvent(`{"limit_id":"codex","primary":` + ok + `,"secondary":7}`), ErrMalformed},
	}
	for name, c := range cases {
		got, err := ParseCodexLine(c.in)
		if got != nil || !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, %v; want %v", name, got, err, c.want)
		}
	}
}

func TestCodexBoundaries(t *testing.T) {
	cases := []struct {
		used, minutes, resets string
		window                string
		pct                   float64
		reset                 string
	}{
		{"0", "300", "1", "5h", 0, "1970-01-01T00:00:01Z"},
		{"0.0", "10080", "1797522692", "weekly", 0, "2026-12-17T15:51:32Z"},
		{"100", "300", "1797522692", "5h", 100, "2026-12-17T15:51:32Z"},
		{"100.0", "300", "1797522692", "5h", 100, "2026-12-17T15:51:32Z"},
		{"99.99", "300", "32503680000", "5h", 99.99, "3000-01-01T00:00:00Z"},
		{"50", "300.0", "1797522692.0", "5h", 50, "2026-12-17T15:51:32Z"},
		{"50", "1", "1797522692", "1m", 50, "2026-12-17T15:51:32Z"},
		{"50", "90", "1797522692", "90m", 50, "2026-12-17T15:51:32Z"},
		{"50", "1440", "1797522692", "1d", 50, "2026-12-17T15:51:32Z"},
		{"50", "20160", "1797522692", "14d", 50, "2026-12-17T15:51:32Z"},
		{"50", "527040", "1797522692", "366d", 50, "2026-12-17T15:51:32Z"},
	}
	for _, c := range cases {
		got, err := ParseCodexLine(codexEvent(`{"limit_id":"codex","primary":` + win(c.used, c.minutes, c.resets) + `}`))
		if err != nil || len(got) != 1 {
			t.Errorf("%+v: %v, %v", c, got, err)
			continue
		}
		wantLimit(t, got[0], c.window, c.pct, c.reset)
	}
	// resets_at just over the cap, minutes just over the cap
	for _, c := range [][2]string{{"300", "32503680001"}, {"527041", "1797522692"}} {
		if got, err := ParseCodexLine(codexEvent(`{"limit_id":"codex","primary":` + win("5", c[0], c[1]) + `}`)); got != nil || !errors.Is(err, ErrMalformed) {
			t.Errorf("%v: got %v, %v", c, got, err)
		}
	}
}

func TestCodexResetsAtMissingOrNull(t *testing.T) {
	for _, w := range []string{
		`{"used_percent":5,"window_minutes":300}`,
		`{"used_percent":5,"window_minutes":300,"resets_at":null}`,
	} {
		got, err := ParseCodexLine(codexEvent(`{"limit_id":"codex","primary":` + w + `}`))
		if err != nil || len(got) != 1 {
			t.Fatalf("%v, %v", got, err)
		}
		wantLimit(t, got[0], "5h", 5, "")
	}
}

func TestCodexOrdersShortestFirst(t *testing.T) {
	got, err := ParseCodexLine(codexEvent(`{"limit_id":"codex","primary":` + win("9", "10080", "1797653509") + `,"secondary":` + win("3", "300", "1797522692") + `}`))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
	if got[0].Window != "5h" || got[1].Window != "weekly" {
		t.Fatalf("order: %+v", got)
	}
}

func TestCodexErrorsDoNotQuoteInput(t *testing.T) {
	secret := "SECRET-/Users/someone/acct-123"
	inputs := [][]byte{
		[]byte(`{"type":"event_msg","payload":{"type":"token_count","rate_limits":` + secret),
		codexEvent(`{"limit_id":"codex","primary":` + win(`"`+secret+`"`, "300", "1") + `}`),
		codexEvent(`"` + secret + `"`),
		codexEvent(`{"limit_id":"codex","primary":` + win("5", "300", `"`+secret+`"`) + `}`),
	}
	for _, in := range inputs {
		_, err := ParseCodexLine(in)
		if err == nil || strings.Contains(err.Error(), "SECRET") || strings.Contains(err.Error(), "Users") {
			t.Errorf("error %v", err)
		}
	}
}

func TestLimitExpired(t *testing.T) {
	r := time.Unix(1000, 0)
	l := Limit{Window: "5h", ResetsAt: &r}
	if l.Expired(time.Unix(999, 0)) || !l.Expired(time.Unix(1000, 0)) || !l.Expired(time.Unix(1001, 0)) {
		t.Fatal("Expired boundary")
	}
	if (Limit{}).Expired(time.Unix(1, 0)) {
		t.Fatal("nil reset is never expired")
	}
}

func TestLimitJSONShape(t *testing.T) {
	r := time.Unix(1797522692, 0).UTC()
	b, _ := json.Marshal([]Limit{{Window: "5h", UsedPercent: 12, ResetsAt: &r}, {Window: "weekly", UsedPercent: 3}})
	want := `[{"window":"5h","usedPercent":12,"resetsAt":"2026-12-17T15:51:32Z"},{"window":"weekly","usedPercent":3}]`
	if string(b) != want {
		t.Fatalf("got %s", b)
	}
}

// ---- watcher ----

func TestWatcherLatestWins(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	notLimit := []byte(`{"type":"event_msg","payload":{"type":"agent_message","message":"hello"}}`)
	stream := bytes.Join([][]byte{notLimit, lines[0], lines[1], notLimit, lines[3], lines[0], notLimit}, []byte("\n"))
	got, err := LatestCodex(bytes.NewReader(stream))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
	wantLimit(t, got[0], "5h", 18, "2026-09-18T15:51:32Z")
	wantLimit(t, got[1], "weekly", 92, "2026-09-20T04:11:49Z")
}

func TestWatcherNothingFound(t *testing.T) {
	for name, in := range map[string]string{
		"empty":    "",
		"no limit": "{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\"}}\n\n\n",
		"garbage":  "not json at all\n\x00\x01\n",
	} {
		got, err := LatestCodex(strings.NewReader(in))
		if got != nil || !errors.Is(err, ErrNoLimits) {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
}

func TestWatcherBrokenLineNeverReplacesGood(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	bad := codexEvent(`{"limit_id":"codex","primary":` + win("500", "300", "1797522692") + `}`)
	noWin := codexEvent(`{"limit_id":"codex","primary":null,"secondary":null}`)
	truncated := lines[1][:len(lines[1])*3/4]
	stream := bytes.Join([][]byte{lines[3], bad, noWin, truncated, bad}, []byte("\n"))
	stream = append(stream, '\n')
	got, err := LatestCodex(bytes.NewReader(stream))
	if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 18) {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherOnlyBrokenReportsError(t *testing.T) {
	bad := codexEvent(`{"limit_id":"codex","primary":` + win("500", "300", "1797522692") + `}`)
	got, err := LatestCodex(bytes.NewReader(append(bad, '\n')))
	if got != nil || !errors.Is(err, ErrMalformed) {
		t.Fatalf("%v, %v", got, err)
	}
	// a later good line replaces the error
	lines := testdataLines(t, "codex_real_lines.jsonl")
	got, err = LatestCodex(bytes.NewReader(append(append(append([]byte(nil), bad...), '\n'), lines[3]...)))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherPartialLastLine(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	cut := lines[1][:len(lines[1])*3/4]
	stream := append(append(append([]byte(nil), lines[3]...), '\n'), cut...)
	got, err := LatestCodex(bytes.NewReader(stream))
	if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 18) {
		t.Fatalf("%v, %v", got, err)
	}
	// a complete last line without newline counts
	got, err = LatestCodex(bytes.NewReader(lines[1]))
	if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 100) {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherResumesAcrossCalls(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	file := append(append(append([]byte(nil), lines[3]...), '\n'), lines[1]...)
	file = append(file, '\n')
	first := len(lines[3]) + 1
	// try every split point of the second line, including inside the key
	for cut := first; cut <= len(file); cut++ {
		var w CodexWatcher
		var calls []float64
		on := func(l []Limit, err error) {
			if err != nil {
				t.Fatalf("cut %d: error reported: %v", cut, err)
			}
			calls = append(calls, l[0].UsedPercent)
		}
		if err := w.Watch(bytes.NewReader(file[:cut]), on); err != nil {
			t.Fatal(err)
		}
		if err := w.Watch(bytes.NewReader(file[cut:]), on); err != nil {
			t.Fatal(err)
		}
		got, err := w.Latest()
		if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 100) {
			t.Fatalf("cut %d: %v, %v", cut, got, err)
		}
		if len(calls) != 2 || calls[0] != 18 || calls[1] != 100 {
			t.Fatalf("cut %d: calls %v", cut, calls)
		}
	}
}

func TestWatcherResumesAfterHugeLine(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	huge := strings.Repeat("x", 3<<20)
	var w CodexWatcher
	if err := w.Watch(strings.NewReader(string(lines[3])+"\n"+huge), nil); err != nil {
		t.Fatal(err)
	}
	// the rest of the huge line, then a good line
	if err := w.Watch(strings.NewReader(`rate_limits"}`+"\n"+string(lines[1])+"\n"), nil); err != nil {
		t.Fatal(err)
	}
	got, err := w.Latest()
	if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 100) {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherCRLF(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	got, err := LatestCodex(bytes.NewReader(append(append([]byte(nil), lines[3]...), '\r', '\n')))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherHugeLinesAreSkipped(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	huge := `{"type":"response_item","payload":{"text":"` + strings.Repeat("x", 3<<20) + `rate_limits"}}`
	// a huge limit-shaped line is skipped too, so the good one before it stays
	hugeLimit := strings.Replace(string(lines[3]), `"info":{`, `"pad":"`+strings.Repeat("y", 2<<20)+`","info":{`, 1)
	stream := strings.Join([]string{string(lines[3]), huge, hugeLimit, string(lines[0])}, "\n") + "\n"
	got, err := LatestCodex(strings.NewReader(stream))
	if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 18) {
		t.Fatalf("%v, %v", got, err)
	}
	// a huge line without a newline at EOF
	got, err = LatestCodex(strings.NewReader(string(lines[3]) + "\n" + huge))
	if err != nil || len(got) != 2 {
		t.Fatalf("%v, %v", got, err)
	}
	// after a huge line, the next line is read normally
	got, err = LatestCodex(strings.NewReader(huge + "\n" + string(lines[1]) + "\n"))
	if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 100) {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherChunkedAndSlowReaders(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	stream := bytes.Join(lines[1:], []byte("\n"))
	for name, r := range map[string]io.Reader{
		"one byte": iotest.OneByteReader(bytes.NewReader(stream)),
		"half":     iotest.HalfReader(bytes.NewReader(stream)),
		"data err": iotest.DataErrReader(bytes.NewReader(stream)),
	} {
		got, err := LatestCodex(r)
		if err != nil || len(got) != 2 || !near(got[0].UsedPercent, 18) {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
}

func TestWatcherReadError(t *testing.T) {
	boom := errors.New("boom")
	got, err := LatestCodex(io.MultiReader(bytes.NewReader([]byte("{}\n")), iotest.ErrReader(boom)))
	if got != nil || !errors.Is(err, boom) {
		t.Fatalf("%v, %v", got, err)
	}
}

func TestWatcherOnChange(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	bad := codexEvent(`{"limit_id":"codex","primary":` + win("500", "300", "1") + `}`)
	stream := bytes.Join([][]byte{
		lines[1], lines[1], // same value twice: one change
		lines[0], // other bucket: no change
		lines[3],
		bad, bad, // broken lines after a good one: no change
		lines[3], // same value again: no change
		lines[1],
	}, []byte("\n"))
	var w CodexWatcher
	var calls []string
	err := w.Watch(bytes.NewReader(stream), func(l []Limit, err error) {
		if err != nil {
			calls = append(calls, "err")
			return
		}
		calls = append(calls, fmt.Sprintf("%.0f", l[0].UsedPercent))
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(calls, ","); got != "100,18,100" {
		t.Fatalf("calls: %s", got)
	}
}

func TestWatcherLatestIsACopy(t *testing.T) {
	var w CodexWatcher
	w.Feed(testdataLines(t, "codex_real_lines.jsonl")[3])
	a, _ := w.Latest()
	a[0].UsedPercent = 77
	b, _ := w.Latest()
	if near(b[0].UsedPercent, 77) {
		t.Fatal("Latest shares memory with the watcher")
	}
}

func TestWatcherFeedBeforeAnything(t *testing.T) {
	var w CodexWatcher
	if l, err := w.Latest(); l != nil || !errors.Is(err, ErrNoLimits) {
		t.Fatalf("%v, %v", l, err)
	}
	if w.Feed([]byte(`{"type":"x"}`)) {
		t.Fatal("non-limit line changed state")
	}
}

func TestWatcherConcurrentLatest(t *testing.T) {
	lines := testdataLines(t, "codex_real_lines.jsonl")
	var stream []byte
	for i := 0; i < 500; i++ {
		stream = append(stream, lines[1+i%3]...)
		stream = append(stream, '\n')
	}
	var w CodexWatcher
	done := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-done:
					return
				default:
					if l, err := w.Latest(); err == nil && len(l) > 0 {
						_ = l[0].UsedPercent
					}
				}
			}
		}()
	}
	err := w.Watch(bytes.NewReader(stream), func(l []Limit, err error) { _, _ = w.Latest() })
	close(done)
	wg.Wait()
	if err != nil {
		t.Fatal(err)
	}
}

func TestNegativeZero(t *testing.T) {
	for _, used := range []string{"-0", "-0.0", "-0e0"} {
		got, err := ParseCodexLine(codexEvent(`{"limit_id":"codex","primary":` + win(used, "300", "1797522692") + `}`))
		if err != nil || len(got) != 1 {
			t.Fatalf("%s: %v, %v", used, got, err)
		}
		if math.Signbit(got[0].UsedPercent) {
			t.Fatalf("%s: negative zero kept", used)
		}
		b, _ := json.Marshal(got)
		if strings.Contains(string(b), "-0") {
			t.Fatalf("%s: marshals as %s", used, b)
		}
	}
}
