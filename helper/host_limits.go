package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/limits"
	"github.com/m-kim77/palinurus/helper/session"
)

const (
	agyID = "agy"

	// codexPollInterval is how often a Codex session's rollout log is read.
	codexPollInterval = 2 * time.Second
	// codexTailBytes is the most of a rollout log read at once. A log can be
	// large; only its end holds the newest limits.
	codexTailBytes = 256 << 10
	// codexRecentDayDirs is how many day folders of sessions/YYYY/MM/DD are
	// looked at, newest first, for this session's rollout file.
	codexRecentDayDirs = 3
	// codexStartSlack lets a rollout file whose time is a little before the
	// start (clock rounding) still count.
	codexStartSlack = 2 * time.Second
	// codexSessionHomeName is a protected session's CODEX_HOME inside the
	// plan's settings folder (the same name as adapter.codexSessionHomeName).
	codexSessionHomeName = "codex-home"

	// agyRefreshInterval is how often `agy usage` is run for a session.
	agyRefreshInterval = 5 * time.Minute
	// agyRunTimeout bounds one `agy usage` run.
	agyRunTimeout = 20 * time.Second
	// agyMinGap is the shortest time between two runs for one account; a
	// result younger than this is shared by that account's sessions.
	agyMinGap = 30 * time.Second
	// agyMaxOutput caps what is read from `agy usage`.
	agyMaxOutput = 1 << 20
	// agyWaitDelay is how long a finished or cancelled run may wait for its
	// output pipe to close before the pipe is cut.
	agyWaitDelay = 2 * time.Second
)

// limitsConfig holds the limits timings and seams. Zero values mean the
// defaults above; tests replace them.
type limitsConfig struct {
	// codexHome is the user's real CODEX_HOME; empty means $CODEX_HOME or ~/.codex.
	codexHome    string
	codexPoll    time.Duration
	agyInterval  time.Duration
	agyTimeout   time.Duration
	agyMinGap    time.Duration
	runAgy       func(ctx context.Context, binary, dir string, env []string) ([]byte, error)
	agyAccountOf func(s *session.Session) (key string, env []string)
}

func durationOr(d, fallback time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return fallback
}

type limitWindowWire struct {
	Window      string  `json:"window"`
	UsedPercent float64 `json:"used_percent"`
	ResetsAtMS  *int64  `json:"resets_at_ms,omitempty"`
}

type limitsMessage struct {
	Type      string            `json:"type"`
	SessionID string            `json:"session_id"`
	Windows   []limitWindowWire `json:"windows"`
}

// wireWindows turns limits into wire windows, leaving out windows that were
// already due to reset (their percent is out of date).
func wireWindows(list []limits.Limit, now time.Time) []limitWindowWire {
	out := []limitWindowWire{}
	for _, l := range list {
		if l.Expired(now) {
			continue
		}
		w := limitWindowWire{Window: l.Window, UsedPercent: l.UsedPercent}
		if l.ResetsAt != nil {
			ms := l.ResetsAt.UnixMilli()
			w.ResetsAtMS = &ms
		}
		out = append(out, w)
	}
	return out
}

func sameWindows(a, b []limitWindowWire) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Window != b[i].Window || a[i].UsedPercent != b[i].UsedPercent ||
			(a[i].ResetsAtMS == nil) != (b[i].ResetsAtMS == nil) ||
			(a[i].ResetsAtMS != nil && *a[i].ResetsAtMS != *b[i].ResetsAtMS) {
			return false
		}
	}
	return true
}

// limitWatch is one session's follower. Its sends and its stop are ordered by
// mu, so nothing is sent after stop returns.
type limitWatch struct {
	mu      sync.Mutex
	stopped bool
	cancel  context.CancelFunc
	last    []limitWindowWire
	sent    bool
	// safe, when set, says whether the account's folder may be read now: no
	// running protected plan can write it. An unsafe folder is skipped.
	safe    func() bool
	skipped atomic.Bool
}

// allowed reports whether the follower may read or run on its account folder,
// and logs one fixed line, once, when it may not.
func (w *limitWatch) allowed() bool {
	if w.safe == nil || w.safe() {
		return true
	}
	if w.skipped.CompareAndSwap(false, true) {
		log.Print("limits skipped: a protected session could write this account's folder")
	}
	return false
}

type agyAccount struct {
	mu     sync.Mutex // held for the whole run: one run at a time per account
	at     time.Time
	limits []limits.Limit
	err    error
}

// limitsMonitor follows the limits of running Codex and agy sessions and
// sends a `limits` message when a value changes.
type limitsMonitor struct {
	h       *host
	cfg     limitsConfig
	mu      sync.Mutex
	watches map[string]*limitWatch
	agy     map[string]*agyAccount
	closed  bool
	wg      sync.WaitGroup
}

func newLimitsMonitor(h *host) *limitsMonitor {
	return &limitsMonitor{h: h, cfg: h.limitsCfg, watches: map[string]*limitWatch{}, agy: map[string]*agyAccount{}}
}

// start follows the session's limits, if its CLI reports any.
func (m *limitsMonitor) start(s *session.Session) {
	var follow func(ctx context.Context, w *limitWatch)
	switch s.Agent {
	case adapter.CodexID:
		since := time.Now().Add(-codexStartSlack)
		follow = func(ctx context.Context, w *limitWatch) {
			// Resolving the real home may read the login shell, so it stays off the event path.
			m.followCodex(ctx, w, s.ID, m.codexHomes(s), since)
		}
	case agyID:
		accountOf := m.cfg.agyAccountOf
		if accountOf == nil {
			accountOf = agyAccountOfProfile
		}
		key, extra := accountOf(s)
		follow = func(ctx context.Context, w *limitWatch) {
			// Detection and the environment may run the login shell or the CLI.
			path := m.h.cliPath(s.Agent)
			env, err := m.h.cliLaunchEnv(s.Agent, path)
			if err != nil {
				log.Printf("agy usage environment unavailable: %v", err)
				return
			}
			m.followAgy(ctx, w, s.ID, path, key, append(env, extra...))
		}
	default:
		return
	}
	ctx, cancel := context.WithCancel(m.h.ctx)
	w := &limitWatch{cancel: cancel}
	if folder := accountFolderOf(s); folder != "" {
		w.safe = func() bool { return m.h.protectedPlansDeny(folder) }
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		cancel()
		return
	}
	m.watches[s.ID] = w
	m.wg.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.wg.Done()
		follow(ctx, w)
	}()
}

// stop ends the session's follower; no `limits` message is sent after it returns.
func (m *limitsMonitor) stop(sessionID string) {
	m.mu.Lock()
	w := m.watches[sessionID]
	delete(m.watches, sessionID)
	m.mu.Unlock()
	if w == nil {
		return
	}
	w.mu.Lock()
	w.stopped = true
	w.mu.Unlock()
	w.cancel()
}

// close stops every follower and waits for them.
func (m *limitsMonitor) close() {
	m.mu.Lock()
	m.closed = true
	all := make([]string, 0, len(m.watches))
	for id := range m.watches {
		all = append(all, id)
	}
	m.mu.Unlock()
	for _, id := range all {
		m.stop(id)
	}
	m.wg.Wait()
}

// resend sends every session's last value again, for a panel that connected
// after it was sent.
func (m *limitsMonitor) resend() {
	m.mu.Lock()
	ids := make([]string, 0, len(m.watches))
	watches := make([]*limitWatch, 0, len(m.watches))
	for id, w := range m.watches {
		ids = append(ids, id)
		watches = append(watches, w)
	}
	m.mu.Unlock()
	for i, w := range watches {
		w.mu.Lock()
		if !w.stopped && w.sent {
			m.h.send(limitsMessage{Type: "limits", SessionID: ids[i], Windows: w.last})
		}
		w.mu.Unlock()
	}
}

// publish sends windows when they differ from what was last sent.
func (m *limitsMonitor) publish(w *limitWatch, sessionID string, windows []limitWindowWire) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stopped || (w.sent && sameWindows(w.last, windows)) {
		return
	}
	w.last, w.sent = windows, true
	m.h.send(limitsMessage{Type: "limits", SessionID: sessionID, Windows: windows})
}

// ---- Codex ----

// codexHomes lists the CODEX_HOMEs to look in: the real one the adapter
// resolved for the session, then the protected session's own temporary home
// (a session home that does not link sessions/ writes its logs there).
func (m *limitsMonitor) codexHomes(s *session.Session) []string {
	var homes []string
	if dir := s.ProfileEnv[adapter.EnvCodexHome]; dir != "" {
		// An account's real home: the rate_limits lines of its sessions land here.
		homes = append(homes, dir)
	} else if dir := m.realCodexHome(); dir != "" {
		homes = append(homes, dir)
	}
	if dir := s.Plan.ConfigDir(); dir != "" {
		homes = append(homes, filepath.Join(dir, codexSessionHomeName))
	}
	return homes
}

// realCodexHome is the real CODEX_HOME as the Codex adapter resolves it, or,
// for another adapter (a test double), the configured, inherited or default one.
func (m *limitsMonitor) realCodexHome() string {
	if agent, ok := m.h.preset(adapter.CodexID); ok {
		if codex, ok := agent.adapter.(adapter.Codex); ok {
			if dir, err := codex.RealCodexHome(); err == nil && dir != "" {
				return dir
			}
		}
	}
	if m.cfg.codexHome != "" {
		return m.cfg.codexHome
	}
	if dir := os.Getenv("CODEX_HOME"); dir != "" {
		return dir
	}
	if m.h.home != "" {
		return filepath.Join(m.h.home, ".codex")
	}
	return ""
}

func (m *limitsMonitor) followCodex(ctx context.Context, w *limitWatch, sessionID string, homes []string, since time.Time) {
	tail := &codexTail{}
	var latest []limits.Limit
	ticker := time.NewTicker(durationOr(m.cfg.codexPoll, codexPollInterval))
	defer ticker.Stop()
	for {
		readable := w.allowed() // nothing is read or shown from an unsafe folder
		if path := ""; readable {
			if path = newestRollout(homes, since); path != "" {
				if got := tail.read(path); got != nil {
					latest = got
				}
			}
		}
		if readable && latest != nil {
			m.publish(w, sessionID, wireWindows(latest, time.Now()))
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// codexTail reads only the end of a growing rollout log, then each new part.
type codexTail struct {
	path    string
	offset  int64
	watcher *limits.CodexWatcher
}

// read returns the newest good limits seen in the file, or nil.
func (t *codexTail) read(path string) []limits.Limit {
	// The name may have been swapped for a link or a FIFO since it was
	// listed: never follow a link, never block on a FIFO, and read only a
	// regular file.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	size := info.Size()
	skipFirstLine := false
	if path != t.path || t.watcher == nil || size < t.offset || size-t.offset > codexTailBytes {
		start := max(0, size-codexTailBytes)
		t.path, t.offset, t.watcher = path, start, &limits.CodexWatcher{}
		skipFirstLine = start > 0
	}
	if size == t.offset {
		return t.latest()
	}
	chunk := make([]byte, size-t.offset)
	n, err := f.ReadAt(chunk, t.offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return t.latest()
	}
	chunk = chunk[:n]
	t.offset += int64(n)
	if skipFirstLine {
		// The tail may start inside a line; drop it up to the next newline.
		if i := bytes.IndexByte(chunk, '\n'); i >= 0 {
			chunk = chunk[i+1:]
		} else {
			chunk = nil
		}
	}
	_ = t.watcher.Watch(bytes.NewReader(chunk), nil)
	return t.latest()
}

func (t *codexTail) latest() []limits.Limit {
	got, err := t.watcher.Latest()
	if err != nil {
		return nil
	}
	return got
}

// newestRollout finds the newest rollout-*.jsonl, changed since `since`, in the
// first home that has one. Only the newest few day folders are listed, and a
// link is never followed.
func newestRollout(homes []string, since time.Time) string {
	for _, home := range homes {
		var best string
		var bestTime time.Time
		for _, day := range recentDayDirs(filepath.Join(home, "sessions")) {
			entries, err := os.ReadDir(day)
			if err != nil {
				continue
			}
			for _, e := range entries {
				name := e.Name()
				if !e.Type().IsRegular() || !strings.HasPrefix(name, "rollout-") || !strings.HasSuffix(name, ".jsonl") {
					continue
				}
				info, err := e.Info()
				if err != nil || info.ModTime().Before(since) {
					continue
				}
				if best == "" || info.ModTime().After(bestTime) {
					best, bestTime = filepath.Join(day, name), info.ModTime()
				}
			}
		}
		if best != "" {
			return best
		}
	}
	return ""
}

// recentDayDirs lists the newest sessions/YYYY/MM/DD folders, newest first.
func recentDayDirs(root string) []string {
	// A sessions folder that is itself a link is not followed.
	if info, err := os.Lstat(root); err != nil || !info.IsDir() {
		return nil
	}
	var days []string
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if len(days) >= codexRecentDayDirs {
			return
		}
		if depth == 3 {
			days = append(days, dir)
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		var names []string
		for _, e := range entries {
			if e.IsDir() { // a link reports false
				names = append(names, e.Name())
			}
		}
		sort.Sort(sort.Reverse(sort.StringSlice(names)))
		for _, name := range names {
			walk(filepath.Join(dir, name), depth+1)
		}
	}
	walk(root, 0)
	return days
}

// ---- agy ----

// accountFolderOf is the folder of the account whose files the limits follower
// reads or runs on: an account's CODEX_HOME or agy HOME. Empty for the default.
func accountFolderOf(s *session.Session) string {
	switch s.Agent {
	case adapter.CodexID:
		return s.ProfileEnv[adapter.EnvCodexHome]
	case agyID:
		return s.ProfileEnv[adapter.EnvHome]
	}
	return ""
}

// agyAccountOfProfile is the agy account of a session: no key and no extra
// environment for the default login, else a key of the account's variables
// and the environment `agy usage` must run with, so each account is asked
// for its own limits and with its own login. The values were checked at start.
func agyAccountOfProfile(s *session.Session) (key string, env []string) {
	home, file := s.ProfileEnv[adapter.EnvHome], s.ProfileEnv[adapter.EnvAgyFileAuth]
	if home == "" && file == "" {
		return "", nil
	}
	if home != "" {
		env = append(env, adapter.EnvHome+"="+home)
	}
	if file != "" {
		env = append(env, adapter.EnvAgyFileAuth+"="+file)
	}
	return strings.Join(env, "\x00"), env
}

func (m *limitsMonitor) account(key string) *agyAccount {
	m.mu.Lock()
	defer m.mu.Unlock()
	a := m.agy[key]
	if a == nil {
		a = &agyAccount{}
		m.agy[key] = a
	}
	return a
}

func (m *limitsMonitor) followAgy(ctx context.Context, w *limitWatch, sessionID, binary, key string, env []string) {
	ticker := time.NewTicker(durationOr(m.cfg.agyInterval, agyRefreshInterval))
	defer ticker.Stop()
	for {
		if !w.allowed() {
			// No `agy usage` on a folder a protected session could have changed.
		} else if got, ok := m.agyUsage(ctx, binary, key, env); ok {
			m.publish(w, sessionID, wireWindows(got, time.Now()))
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// agyUsage returns the account's limits. Runs for one account never overlap,
// and a result younger than agyMinGap is shared instead of asking again.
func (m *limitsMonitor) agyUsage(ctx context.Context, binary, key string, env []string) ([]limits.Limit, bool) {
	acc := m.account(key)
	acc.mu.Lock()
	defer acc.mu.Unlock()
	if ctx.Err() != nil {
		return nil, false
	}
	if gap := durationOr(m.cfg.agyMinGap, agyMinGap); acc.at.IsZero() || time.Since(acc.at) >= gap {
		run := m.cfg.runAgy
		if run == nil {
			run = runAgyUsage
		}
		runCtx, cancel := context.WithTimeout(ctx, durationOr(m.cfg.agyTimeout, agyRunTimeout))
		out, err := run(runCtx, binary, m.h.home, env)
		cancel()
		if ctx.Err() != nil {
			return nil, false
		}
		acc.at = time.Now()
		if err == nil {
			acc.limits, acc.err = limits.ParseAgyUsage(out)
		} else {
			acc.limits, acc.err = nil, err
		}
	}
	return acc.limits, acc.err == nil && acc.limits != nil
}

// cappedBuffer keeps the first limit bytes written and drops the rest, so a
// child that prints a lot is drained, not blocked.
type cappedBuffer struct {
	buf  bytes.Buffer
	over bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	n := len(p) // the full length is reported, so os/exec keeps draining
	if room := agyMaxOutput - c.buf.Len(); len(p) > room {
		c.over = true
		p = p[:room]
	}
	c.buf.Write(p)
	return n, nil
}

// runAgyUsage runs `agy usage` in dir with the given extra environment and
// returns at most agyMaxOutput bytes of stdout. The child gets its own process
// group, and when ctx ends the whole group is killed, so a helper process that
// keeps stdout open cannot hold the call past the timeout.
func runAgyUsage(ctx context.Context, binary, dir string, env []string) ([]byte, error) {
	if binary == "" {
		return nil, errors.New("agy is not installed")
	}
	out := &cappedBuffer{}
	cmd := exec.CommandContext(ctx, binary, "usage")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	cmd.Stdout = out
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return killGroup(cmd.Process) }
	cmd.WaitDelay = agyWaitDelay
	if err := cmd.Start(); err != nil {
		return nil, errors.New("agy usage did not start")
	}
	err := cmd.Wait()
	// Whatever the child left behind in its group ends with the call.
	_ = killGroup(cmd.Process)
	switch {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case out.over:
		return nil, errors.New("agy usage printed too much")
	case err != nil && !(errors.Is(err, exec.ErrWaitDelay) && cmd.ProcessState != nil && cmd.ProcessState.Success()):
		return nil, errors.New("agy usage failed")
	}
	return out.buf.Bytes(), nil
}

func killGroup(p *os.Process) error {
	if p == nil {
		return nil
	}
	if err := syscall.Kill(-p.Pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

// cliPath is where the agent's CLI was found, or "".
func (h *host) cliPath(agentID string) string {
	agent, ok := h.preset(agentID)
	if !ok {
		return ""
	}
	detection, err := agent.adapter.Detect()
	if err != nil || !detection.Installed {
		return ""
	}
	return detection.Path
}

// cliLaunchEnv is the environment the adapter launches the agent's CLI with,
// for the helper's own runs of it. Only a generic CLI has one.
func (h *host) cliLaunchEnv(agentID, cliPath string) ([]string, error) {
	agent, ok := h.preset(agentID)
	if !ok {
		return nil, nil
	}
	if generic, ok := agent.adapter.(adapter.GenericCLI); ok {
		return generic.LaunchEnv(cliPath)
	}
	return nil, nil
}

// sessionStarted opens what a session needs after it starts: its photo
// folder when it has a t folder, and its limits follower.
func (h *host) sessionStarted(sessionID string) {
	active := h.sessions.Find(sessionID)
	if active == nil {
		return
	}
	if sessionPhotoFolder(active) != "" {
		if _, err := h.openPhotos(active); err != nil {
			log.Printf("could not open a session's photo folder: %v", err)
		}
	}
	h.limits.start(active)
}

// sessionEnded stops the limits follower and deletes the session's photos.
func (h *host) sessionEnded(sessionID string) {
	h.limits.stop(sessionID)
	h.closePhotos(sessionID)
}
