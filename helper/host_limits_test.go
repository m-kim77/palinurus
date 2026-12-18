package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/limits"
	"github.com/m-kim77/palinurus/helper/session"
)

const testPoll = 20 * time.Millisecond

// codexLine is a token_count line of the main "codex" limit.
func codexLine(used5h, usedWeek float64, resetsAt time.Time) string {
	return fmt.Sprintf(`{"timestamp":"2026-12-18T00:00:00Z","type":"event_msg","payload":{"type":"token_count","info":null,`+
		`"rate_limits":{"limit_id":"codex","primary":{"used_percent":%v,"window_minutes":300,"resets_at":%d},`+
		`"secondary":{"used_percent":%v,"window_minutes":10080,"resets_at":%d}}}}`+"\n",
		used5h, resetsAt.Unix(), usedWeek, resetsAt.Add(24*time.Hour).Unix())
}

func appendTo(t *testing.T, path, text string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(text); err != nil {
		t.Fatal(err)
	}
}

func rolloutPath(home string) string {
	return filepath.Join(home, "sessions", "2026", "12", "18", "rollout-2026-12-18T00-00-00-abc.jsonl")
}

func makeRollout(t *testing.T, home string) string {
	t.Helper()
	path := rolloutPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

// limitsFixture starts a fixture session whose agent id is the CLI under test.
func limitsFixture(t *testing.T, agent string, tweak func(*hostConfig)) protectionFixture {
	t.Helper()
	return newProtectionFixture(t, func(c *hostConfig) {
		c.presets[0].id = agent
		c.limitsCfg.codexPoll = testPoll
		if tweak != nil {
			tweak(c)
		}
	})
}

// startAs starts a session of the CLI under test.
func startAs(f protectionFixture, agent string, protected bool) {
	extra := map[string]any{"agent": agent}
	if protected {
		extra = protectedStart(f)
		extra["agent"] = agent
	}
	f.start(extra)
}

func startLimitsSession(f protectionFixture, p *framePump, agent string, protected bool) (id, tmp string) {
	startAs(f, agent, protected)
	return p.startedTmp()
}

func windowsOf(t *testing.T, msg map[string]any) []map[string]any {
	t.Helper()
	list, ok := msg["windows"].([]any)
	if !ok {
		t.Fatalf("windows = %v", msg["windows"])
	}
	out := make([]map[string]any, len(list))
	for i, w := range list {
		out[i] = w.(map[string]any)
	}
	return out
}

func TestCodexLimitsFollowTheSessionHomeLog(t *testing.T) {
	f := limitsFixture(t, "codex", func(c *hostConfig) { c.limitsCfg.codexHome = t.TempDir() })
	p := newFramePump(f.client)
	id, tmp := startLimitsSession(f, p, "codex", true)
	home := filepath.Join(filepath.Dir(tmp), "c", "codex-home")
	log := makeRollout(t, home)
	reset := time.Now().Add(2 * time.Hour).Truncate(time.Second)

	// Nothing is sent before a limit line exists.
	p.none("limits", 100*time.Millisecond)
	appendTo(t, log, `{"type":"session_meta"}`+"\n"+codexLine(12, 40, reset))
	msg := p.next("limits")
	ws := windowsOf(t, msg)
	if msg["session_id"] != id || len(ws) != 2 || ws[0]["window"] != "5h" || ws[0]["used_percent"] != 12.0 ||
		ws[0]["resets_at_ms"] != float64(reset.UnixMilli()) || ws[1]["window"] != "weekly" || ws[1]["used_percent"] != 40.0 {
		t.Fatalf("limits = %v", msg)
	}

	// An identical line, other lines and a half-written line send nothing;
	// the next change is the very next message.
	appendTo(t, log, codexLine(12, 40, reset)+`{"type":"event_msg","payload":{"type":"agent_message"}}`+"\n"+`{"type":"event_msg","payl`)
	p.none("limits", 150*time.Millisecond)
	appendTo(t, log, `oad":{"type":"agent_message"}}`+"\n"+codexLine(13, 40, reset))
	ws = windowsOf(t, p.next("limits"))
	if ws[0]["used_percent"] != 13.0 {
		t.Fatalf("windows = %v", ws)
	}

	// A broken limit line never replaces a good value.
	appendTo(t, log, `{"type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":"x"}}}}`+"\n")
	p.none("limits", 150*time.Millisecond)

	// Stops with the session: later log lines send nothing.
	f.client.send(map[string]any{"type": "stop", "session_id": id})
	p.next("exit")
	log = makeRollout(t, home) // the session folder was removed with the session
	appendTo(t, log, codexLine(50, 50, reset))
	p.none("limits", 200*time.Millisecond)
	if err := os.RemoveAll(filepath.Dir(tmp)); err != nil { // the folder made above
		t.Fatal(err)
	}
}

func TestCodexLimitsFallBackToTheRealHomeAndIgnoreOldLogs(t *testing.T) {
	realHome := t.TempDir()
	f := limitsFixture(t, "codex", func(c *hostConfig) { c.limitsCfg.codexHome = realHome })
	p := newFramePump(f.client)
	old := makeRollout(t, realHome)
	appendTo(t, old, codexLine(99, 99, time.Now().Add(time.Hour)))
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(old, past, past); err != nil {
		t.Fatal(err)
	}
	startLimitsSession(f, p, "codex", false)

	// A log from before the session is another session's.
	p.none("limits", 200*time.Millisecond)

	fresh := filepath.Join(filepath.Dir(old), "rollout-2026-12-18T01-00-00-def.jsonl")
	appendTo(t, fresh, codexLine(7, 8, time.Now().Add(time.Hour)))
	ws := windowsOf(t, p.next("limits"))
	if ws[0]["used_percent"] != 7.0 {
		t.Fatalf("windows = %v", ws)
	}
}

func TestCodexLimitsReadOnlyTheTailOfALargeLog(t *testing.T) {
	realHome := t.TempDir()
	f := limitsFixture(t, "codex", func(c *hostConfig) { c.limitsCfg.codexHome = realHome })
	p := newFramePump(f.client)
	startLimitsSession(f, p, "codex", false)
	log := makeRollout(t, realHome)
	reset := time.Now().Add(time.Hour)
	// An early limit line, then more than the tail of other lines.
	filler := make([]byte, 0, 2*codexTailBytes)
	for len(filler) < 2*codexTailBytes {
		filler = append(filler, []byte(`{"type":"event_msg","payload":{"type":"agent_message","text":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}}`+"\n")...)
	}
	appendTo(t, log, codexLine(1, 1, reset)+string(filler)+codexLine(21, 22, reset))
	ws := windowsOf(t, p.next("limits"))
	if ws[0]["used_percent"] != 21.0 {
		t.Fatalf("windows = %v", ws)
	}
}

func TestCodexExpiredWindowsAreNotSent(t *testing.T) {
	realHome := t.TempDir()
	f := limitsFixture(t, "codex", func(c *hostConfig) { c.limitsCfg.codexHome = realHome })
	p := newFramePump(f.client)
	startLimitsSession(f, p, "codex", false)
	log := makeRollout(t, realHome)
	appendTo(t, log, codexLine(80, 10, time.Now().Add(-48*time.Hour)))
	msg := p.next("limits")
	if ws := windowsOf(t, msg); len(ws) != 0 {
		t.Fatalf("expired windows sent: %v", ws)
	}
}

func TestOtherCLIsSendNoLimits(t *testing.T) {
	realHome := t.TempDir()
	f := limitsFixture(t, "claude", func(c *hostConfig) {
		c.limitsCfg.codexHome = realHome
		c.limitsCfg.runAgy = func(context.Context, string, string, []string) ([]byte, error) {
			t.Error("agy usage ran for another CLI")
			return nil, nil
		}
	})
	p := newFramePump(f.client)
	startLimitsSession(f, p, "claude", false)
	appendTo(t, makeRollout(t, realHome), codexLine(5, 5, time.Now().Add(time.Hour)))
	p.none("limits", 200*time.Millisecond)
}

// agyReset is a fixed reset time, as agy prints one that stays the same.
var agyReset = time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)

// fakeAgy is a stand-in for `agy usage`.
type fakeAgy struct {
	mu      sync.Mutex
	percent int
	runs    atomic.Int32
	running atomic.Int32
	overlap atomic.Bool
	delay   time.Duration
	gotEnv  [][]string
}

func (a *fakeAgy) run(ctx context.Context, _, _ string, env []string) ([]byte, error) {
	if a.running.Add(1) > 1 {
		a.overlap.Store(true)
	}
	defer a.running.Add(-1)
	a.runs.Add(1)
	a.mu.Lock()
	a.gotEnv = append(a.gotEnv, env)
	percent := a.percent
	a.mu.Unlock()
	select {
	case <-time.After(a.delay):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return []byte(fmt.Sprintf("Gemini Models\tWeekly Limit Remaining\t%d%%\t%s\n", percent, agyReset)), nil
}

func (a *fakeAgy) set(percent int) {
	a.mu.Lock()
	a.percent = percent
	a.mu.Unlock()
}

func TestAgyLimitsRunAtStartThenOnTheInterval(t *testing.T) {
	agy := &fakeAgy{percent: 70}
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		c.limitsCfg.runAgy = agy.run
		c.limitsCfg.agyInterval = 80 * time.Millisecond
		c.limitsCfg.agyMinGap = time.Millisecond
	})
	p := newFramePump(f.client)
	id, _ := startLimitsSession(f, p, "agy", true)

	msg := p.next("limits")
	ws := windowsOf(t, msg)
	if msg["session_id"] != id || len(ws) != 1 || ws[0]["window"] != "weekly" || ws[0]["used_percent"] != 30.0 || ws[0]["resets_at_ms"] == nil {
		t.Fatalf("limits = %v", msg)
	}
	// Runs again on the interval, but an unchanged value sends nothing.
	deadline := time.Now().Add(3 * time.Second)
	for agy.runs.Load() < 3 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if agy.runs.Load() < 3 {
		t.Fatalf("agy usage ran %d times", agy.runs.Load())
	}
	p.none("limits", 100*time.Millisecond)

	agy.set(40)
	if ws := windowsOf(t, p.next("limits")); ws[0]["used_percent"] != 60.0 {
		t.Fatalf("windows = %v", ws)
	}

	// Stops with the session.
	f.client.send(map[string]any{"type": "stop", "session_id": id})
	p.next("exit")
	time.Sleep(50 * time.Millisecond) // a run that was already going may finish
	runs := agy.runs.Load()
	agy.set(10)
	p.none("limits", 300*time.Millisecond)
	if agy.runs.Load() != runs {
		t.Fatalf("agy usage kept running after the session ended: %d -> %d", runs, agy.runs.Load())
	}
}

func TestAgyUsageNeverRunsInParallelForOneAccount(t *testing.T) {
	agy := &fakeAgy{percent: 70, delay: 60 * time.Millisecond}
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		c.limitsCfg.runAgy = agy.run
		c.limitsCfg.agyInterval = 30 * time.Millisecond
		c.limitsCfg.agyMinGap = time.Millisecond
	})
	p := newFramePump(f.client)
	startAs(f, "agy", true)
	first, _ := p.startedTmp()
	startAs(f, "agy", true)
	second, _ := p.startedTmp()

	seen := map[string]bool{}
	for len(seen) < 2 {
		seen[p.next("limits")["session_id"].(string)] = true
	}
	if !seen[first] || !seen[second] {
		t.Fatalf("limits for %v", seen)
	}
	time.Sleep(300 * time.Millisecond)
	if agy.overlap.Load() {
		t.Fatal("two agy usage runs overlapped")
	}
}

func TestAgyResultIsSharedWithinTheMinimumGap(t *testing.T) {
	agy := &fakeAgy{percent: 70}
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		c.limitsCfg.runAgy = agy.run
		c.limitsCfg.agyMinGap = time.Minute
	})
	p := newFramePump(f.client)
	startAs(f, "agy", true)
	p.startedTmp()
	startAs(f, "agy", true)
	p.startedTmp()
	p.next("limits")
	p.next("limits")
	if agy.runs.Load() != 1 {
		t.Fatalf("agy usage ran %d times for one account", agy.runs.Load())
	}
}

func TestAgyFailureAndBrokenOutputSendNothing(t *testing.T) {
	var calls atomic.Int32
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		c.limitsCfg.agyInterval = 30 * time.Millisecond
		c.limitsCfg.agyMinGap = time.Millisecond
		c.limitsCfg.runAgy = func(context.Context, string, string, []string) ([]byte, error) {
			if calls.Add(1)%2 == 0 {
				return nil, errors.New("agy failed")
			}
			return []byte("not a usage table"), nil
		}
	})
	p := newFramePump(f.client)
	startLimitsSession(f, p, "agy", false)
	p.none("limits", 250*time.Millisecond)
	if calls.Load() < 2 {
		t.Fatalf("agy usage ran %d times", calls.Load())
	}
}

func TestAgyRunIsCutByTheTimeout(t *testing.T) {
	var cancelled atomic.Bool
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		c.limitsCfg.agyTimeout = 50 * time.Millisecond
		c.limitsCfg.runAgy = func(ctx context.Context, _, _ string, _ []string) ([]byte, error) {
			<-ctx.Done()
			cancelled.Store(true)
			return nil, ctx.Err()
		}
	})
	p := newFramePump(f.client)
	startLimitsSession(f, p, "agy", false)
	deadline := time.Now().Add(2 * time.Second)
	for !cancelled.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !cancelled.Load() {
		t.Fatal("a hung agy usage was not cut by its timeout")
	}
	p.none("limits", 50*time.Millisecond)
}

func TestHelloResendsTheLastLimits(t *testing.T) {
	agy := &fakeAgy{percent: 70}
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		c.limitsCfg.runAgy = agy.run
		c.limitsCfg.agyMinGap = time.Minute
	})
	p := newFramePump(f.client)
	startLimitsSession(f, p, "agy", false)
	p.next("limits")
	f.client.send(map[string]any{"type": "hello", "version": version})
	p.next("hello")
	if ws := windowsOf(t, p.next("limits")); ws[0]["used_percent"] != 30.0 {
		t.Fatalf("windows = %v", ws)
	}
}

func TestNewestRolloutPrefersTheFirstHomeAndSkipsLinks(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	since := time.Now().Add(-time.Minute)
	if got := newestRollout([]string{first, second}, since); got != "" {
		t.Fatalf("found %q in empty homes", got)
	}
	inSecond := makeRollout(t, second)
	appendTo(t, inSecond, "{}\n")
	if got := newestRollout([]string{first, second}, since); got != inSecond {
		t.Fatalf("got %q, want the second home's file", got)
	}
	inFirst := makeRollout(t, first)
	appendTo(t, inFirst, "{}\n")
	if got := newestRollout([]string{first, second}, since); got != inFirst {
		t.Fatalf("got %q, want the first home's file", got)
	}
	// A rollout that is a link is not followed.
	third := t.TempDir()
	link := rolloutPath(third)
	if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(inSecond, link); err != nil {
		t.Fatal(err)
	}
	if got := newestRollout([]string{third}, since); got != "" {
		t.Fatalf("followed a link: %q", got)
	}
}

func TestWireWindowsDropsExpiredAndKeepsEmptyList(t *testing.T) {
	now := time.Now()
	past, future := now.Add(-time.Minute), now.Add(time.Hour)
	got := wireWindows([]limits.Limit{
		{Window: "5h", UsedPercent: 10, ResetsAt: &past},
		{Window: "weekly", UsedPercent: 20, ResetsAt: &future},
		{Window: "monthly", UsedPercent: 30},
	}, now)
	if len(got) != 2 || got[0].Window != "weekly" || *got[0].ResetsAtMS != future.UnixMilli() || got[1].ResetsAtMS != nil {
		t.Fatalf("windows = %+v", got)
	}
	if empty := wireWindows(nil, now); empty == nil || len(empty) != 0 {
		t.Fatalf("empty = %#v; want a non-nil empty list", empty)
	}
}

// hangingAgy writes a fake agy that leaves a child holding stdout open and
// then hangs. It records the child's pid in pidFile.
func hangingAgy(t *testing.T) (script, pidFile string) {
	t.Helper()
	dir := t.TempDir()
	pidFile = filepath.Join(dir, "pid")
	script = filepath.Join(dir, "agy")
	body := "#!/bin/sh\nsleep 30 &\necho $! > " + pidFile + "\nsleep 30\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	return script, pidFile
}

func pidAlive(pid int) bool { return syscall.Kill(pid, 0) == nil }

func readPid(t *testing.T, pidFile string) int {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(pidFile); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil {
				return pid
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("fake agy did not start")
	return 0
}

func TestRunAgyUsageIsCutByTheTimeoutEvenWhenAChildKeepsStdoutOpen(t *testing.T) {
	script, pidFile := hangingAgy(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	started := time.Now()
	_, err := runAgyUsage(ctx, script, t.TempDir(), nil)
	if err == nil {
		t.Fatal("a hung agy usage returned no error")
	}
	if took := time.Since(started); took > agyWaitDelay+2*time.Second {
		t.Fatalf("returned after %v", took)
	}
	child := readPid(t, pidFile)
	deadline := time.Now().Add(2 * time.Second)
	for pidAlive(child) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if pidAlive(child) {
		t.Fatal("the child left in agy's process group was not killed")
	}
}

func TestRunAgyUsageCapsOutputAndRunsInTheGivenFolder(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "agy")
	body := "#!/bin/sh\npwd\necho \"$PALINURUS_TEST_AGY\"\nhead -c 3000000 /dev/zero | tr '\\0' x\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	_, err := runAgyUsage(context.Background(), script, dir, []string{"PALINURUS_TEST_AGY=forwarded"})
	if err == nil || !strings.Contains(err.Error(), "too much") {
		t.Fatalf("err = %v; want the output cap", err)
	}
	ok := filepath.Join(dir, "agy2")
	body = "#!/bin/sh\npwd\necho \"$PALINURUS_TEST_AGY\"\n"
	if err := os.WriteFile(ok, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	out, err := runAgyUsage(context.Background(), ok, dir, []string{"PALINURUS_TEST_AGY=forwarded"})
	resolved, _ := filepath.EvalSymlinks(dir)
	if err != nil || !strings.Contains(string(out), resolved) || !strings.Contains(string(out), "forwarded") {
		t.Fatalf("out = %q, err = %v", out, err)
	}
}

// hangingAgyPreset is a session CLI whose detected path is the fake agy.
type hangingAgyPreset struct {
	testPreset
	path string
}

func (a hangingAgyPreset) Detect() (session.Detection, error) {
	return session.Detection{Installed: true, Path: a.path, Version: "test"}, nil
}

func TestHelperExitDoesNotHangOnAHungAgyUsage(t *testing.T) {
	script, pidFile := hangingAgy(t)
	f := newProtectionFixture(t, func(c *hostConfig) {
		c.presets[0].id = "agy"
		c.presets[0].adapter = hangingAgyPreset{testPreset: testPreset{script: printEnvScript}, path: script}
		c.limitsCfg.agyTimeout = time.Minute // only the helper's exit may cut it
	})
	p := newFramePump(f.client)
	startAs(f, "agy", true)
	id, _ := p.startedTmp()
	child := readPid(t, pidFile)
	if !pidAlive(child) {
		t.Fatal("fake agy child not running")
	}

	_ = f.client.in.Close() // stdin EOF: the helper exits
	select {
	case <-f.client.done:
	case <-time.After(hostShutdownWait):
		t.Fatal("helper exit hung on agy usage")
	}
	_ = id
	deadline := time.Now().Add(2 * time.Second)
	for pidAlive(child) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if pidAlive(child) {
		t.Fatal("agy usage's child outlived the helper")
	}
}

func TestAgyUsageRunsInTheHomeFolder(t *testing.T) {
	var gotDir atomic.Value
	var home string
	agy := &fakeAgy{percent: 70}
	f := limitsFixture(t, "agy", func(c *hostConfig) {
		home = c.home
		c.limitsCfg.runAgy = func(ctx context.Context, binary, dir string, env []string) ([]byte, error) {
			gotDir.Store(dir)
			return agy.run(ctx, binary, dir, env)
		}
	})
	p := newFramePump(f.client)
	startLimitsSession(f, p, "agy", false)
	p.next("limits")
	if gotDir.Load() != home {
		t.Fatalf("agy usage ran in %v, want %q", gotDir.Load(), home)
	}
}

func TestAgyUsageGetsTheAdapterEnvironment(t *testing.T) {
	h := &host{hostConfig: hostConfig{presets: []agentPreset{
		{id: "agy", adapter: adapter.GenericCLI{Profile: adapter.AgyProfile}},
		{id: "plain", adapter: testPreset{}},
	}}}
	script := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	env, err := h.cliLaunchEnv("agy", script)
	if err != nil || len(env) == 0 || !strings.HasPrefix(env[0], "PATH=") || !strings.Contains(env[0], filepath.Dir(script)) {
		t.Fatalf("env = %v, err = %v; want the adapter's PATH starting with the CLI's folder", env, err)
	}
	if env, err := h.cliLaunchEnv("plain", script); env != nil || err != nil {
		t.Fatalf("a non-generic adapter has no launch env: %v, %v", env, err)
	}
}

func TestCodexTailNeverBlocksOnASwappedFIFO(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rollout-x.jsonl")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan []limits.Limit, 1)
	go func() { done <- (&codexTail{}).read(path) }()
	select {
	case got := <-done:
		if got != nil {
			t.Fatalf("read limits from a FIFO: %v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reading a swapped-in FIFO blocked")
	}

	// A link swapped in for the log is not followed either.
	target := filepath.Join(dir, "real.jsonl")
	appendTo(t, target, codexLine(5, 5, time.Now().Add(time.Hour)))
	link := filepath.Join(dir, "rollout-link.jsonl")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if got := (&codexTail{}).read(link); got != nil {
		t.Fatalf("followed a link: %v", got)
	}
}

func TestSymlinkedSessionsFolderIsNotFollowed(t *testing.T) {
	elsewhere, home := t.TempDir(), t.TempDir()
	appendTo(t, makeRollout(t, elsewhere), "{}\n")
	if err := os.Symlink(filepath.Join(elsewhere, "sessions"), filepath.Join(home, "sessions")); err != nil {
		t.Fatal(err)
	}
	if got := newestRollout([]string{home}, time.Now().Add(-time.Minute)); got != "" {
		t.Fatalf("followed a symlinked sessions folder: %q", got)
	}
}

func TestCodexHomeIsTheAdapterResolvedOneFirst(t *testing.T) {
	resolved := t.TempDir()
	h := &host{hostConfig: hostConfig{
		home:    t.TempDir(),
		presets: []agentPreset{{id: "codex", adapter: adapter.Codex{CodexHome: resolved}}},
	}}
	m := newLimitsMonitor(h)
	if got := m.codexHomes(&session.Session{}); len(got) != 1 || got[0] != resolved {
		t.Fatalf("homes = %v, want [%q]", got, resolved)
	}
}

func TestCodexRealHomeLogWinsOverTheSessionHomeLog(t *testing.T) {
	realHome := t.TempDir()
	f := limitsFixture(t, "codex", func(c *hostConfig) { c.limitsCfg.codexHome = realHome })
	p := newFramePump(f.client)
	_, tmp := startLimitsSession(f, p, "codex", true)
	// The session home gets a log with other numbers; the real home's log is the one followed.
	appendTo(t, makeRollout(t, realHome), codexLine(11, 11, time.Now().Add(time.Hour)))
	if ws := windowsOf(t, p.next("limits")); ws[0]["used_percent"] != 11.0 {
		t.Fatalf("windows = %v", ws)
	}
	appendTo(t, makeRollout(t, filepath.Join(filepath.Dir(tmp), "c", "codex-home")), codexLine(30, 30, time.Now().Add(time.Hour)))
	p.none("limits", 200*time.Millisecond)
}
