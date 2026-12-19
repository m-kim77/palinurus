package session

import (
	"cmp"
	"crypto/rand"
	"slices"
	"strconv"
	"sync"

	"github.com/m-kim77/palinurus/helper/control"
	"github.com/m-kim77/palinurus/helper/sandbox"
)

type EventKind string

const (
	Control   EventKind = "control"
	Started   EventKind = "started"
	PTYOutput EventKind = "pty_output"
	Activity  EventKind = "activity"
	Exited    EventKind = "exit"
)

type Event struct {
	Control     control.Event
	Kind        EventKind
	SessionID   string
	WorkspaceID string
	Agent       string
	Data        []byte
	Status      Status
	Code        int
	UserStopped bool
	// Protection is set on Started.
	Protection sandbox.Status
	// ProofSecret is set on Started: the session's MCP proof secret, for the
	// panel only. Never log or audit an Event whole.
	ProofSecret string
}

type StartRequest struct {
	MCP         MCPEndpoint
	WorkspaceID string
	Mode        string
	Dir         string
	Agent       string
	TaskID      string
	Resume      bool
	Cols, Rows  uint16
	// Plan is nil when the panel asked for no folder protection, or when the
	// user started a failed protection without it. Its temp folder becomes
	// TMPDIR; its session folder is removed with the session.
	Plan       *sandbox.Plan
	Protection sandbox.Status
	// EnvRoot is the private folder (pal-s-<pid>-*) of a session without a
	// protection plan: its m folder holds the session's proof secret and, for
	// an adapter that writes one, session-env.json. The CLI and its MCP server
	// get the folder in PALINURUS_SESSION_DIR, and it is removed with the
	// session. Empty for protected sessions (the plan has their folders) and
	// when no private folder could be made.
	EnvRoot string
	// ProfileEnv is the account's environment (CODEX_HOME, CLAUDE_CONFIG_DIR,
	// HOME, AGY_CLI_FORCE_FILE_TOKEN_STORAGE), already checked by the host.
	// It reaches the CLI before the adapter's own variables and never
	// overrides PALINURUS_*, TMPDIR or a sandbox's own HOME. Adapters read it
	// to find the account's real login folder.
	ProfileEnv map[string]string
	// Effort is the thinking depth the panel asked for, already checked for
	// this CLI by adapter.ValidateEffort; empty keeps the CLI's own setting.
	Effort string
}

// MaxSessions caps the CLI sessions one helper runs at once, over all
// accounts. The panel keeps its own, lower per-account limit.
const MaxSessions = 8

// ErrSessionLimit is returned by Start when MaxSessions sessions are running.
var ErrSessionLimit = NewUserError("session_limit",
	"CLI 세션은 한 번에 "+strconv.Itoa(MaxSessions)+"개까지 열 수 있습니다. 다른 세션을 종료한 뒤 다시 시작해 주세요.")

// AgentManager runs several sessions at once; messages address a session by
// id. The current session is the latest started, while it runs.
type AgentManager struct {
	mu       sync.Mutex
	sessions map[string]*Session
	current  *Session
	nextSeq  uint64
	closed   bool
	// pending counts starts that hold a slot but are not in sessions yet.
	pending  int
	starting sync.WaitGroup
	// pendingWorkspaces counts the starts that hold a slot, by workspace.
	pendingWorkspaces map[string]int
	// StartedGuard, if set, is held while a new session enters the manager
	// and its Started event is published, and not while its adapter and
	// process start. A caller that snapshots the sessions under the same
	// lock never sees a session whose Started it has not yet been sent.
	StartedGuard sync.Locker

	subsMu      sync.Mutex
	subscribers map[uint64]func(Event)
	nextSubID   uint64
}

// Subscribe observes all sessions without owning their lifetime. Callbacks
// run in stream order. They should return promptly, treat Data as read-only,
// and avoid calling lifecycle methods on the manager or session.
func (m *AgentManager) Subscribe(receive func(Event)) func() {
	m.subsMu.Lock()
	if m.subscribers == nil {
		m.subscribers = make(map[uint64]func(Event))
	}
	id := m.nextSubID
	m.nextSubID++
	m.subscribers[id] = receive
	m.subsMu.Unlock()
	return func() {
		m.subsMu.Lock()
		delete(m.subscribers, id)
		m.subsMu.Unlock()
	}
}

func (m *AgentManager) publish(event Event) {
	m.subsMu.Lock()
	subscribers := make([]func(Event), 0, len(m.subscribers))
	for _, receive := range m.subscribers {
		subscribers = append(subscribers, receive)
	}
	m.subsMu.Unlock()
	for _, receive := range subscribers {
		receive(event)
	}
}

// Start launches a session beside the running ones. The slot is reserved
// under the lock; the adapter and launch run without it, so other sessions'
// messages never wait on a start.
func (m *AgentManager) Start(request StartRequest, adapter Adapter) (*Session, error) {
	if err := m.reserve(request); err != nil {
		removeTempFiles(sessionTemp(request))
		return nil, err
	}
	defer m.starting.Done()

	m.mu.Lock()
	m.nextSeq++
	seq := m.nextSeq
	m.mu.Unlock()
	secret, err := newProofSecret()
	if err != nil {
		m.mu.Lock()
		m.releasePendingLocked(request)
		m.mu.Unlock()
		removeTempFiles(sessionTemp(request))
		return nil, err
	}
	s := &Session{
		ID:           rand.Text(),
		secret:       secret,
		StartRequest: request,
		seq:          seq,
		adapter:      adapter,
		stop:         make(chan struct{}),
		done:         make(chan struct{}),
		status:       Running,
		output:       newOutputRing(),
	}
	fail := func(files []string, err error) (*Session, error) {
		m.mu.Lock()
		m.releasePendingLocked(request)
		m.mu.Unlock()
		m.removeUnshared(s, files)
		return nil, err
	}
	if err := writeProofSecret(request, secret); err != nil {
		return fail(sessionTemp(request), err)
	}
	ctl, err := listenControl()
	if err != nil {
		return fail(sessionTemp(request), err)
	}
	s.ctl = ctl
	launch := adapter.Start
	if request.Resume {
		launch = func(s *Session) (LaunchSpec, error) { return adapter.Resume(s, "") }
	}
	spec, err := launch(s)
	tempFiles := append(slices.Clone(spec.TempFiles), sessionTemp(request)...)
	if err != nil {
		ctl.end()
		return fail(tempFiles, err)
	}
	cmd, err := s.launch(spec)
	if err != nil {
		ctl.end()
		return fail(tempFiles, err)
	}
	s.Transcript = spec.Transcript
	s.tempFiles = tempFiles

	if m.StartedGuard != nil {
		m.StartedGuard.Lock()
	}
	m.mu.Lock()
	m.releasePendingLocked(request)
	if m.sessions == nil {
		m.sessions = make(map[string]*Session)
	}
	m.sessions[s.ID] = s
	m.current = s
	m.mu.Unlock()

	m.publish(Event{Kind: Started, SessionID: s.ID, WorkspaceID: s.WorkspaceID, Agent: s.Agent, Protection: s.Protection, ProofSecret: s.secret})
	if m.StartedGuard != nil {
		m.StartedGuard.Unlock()
	}
	s.run(cmd, func(files []string) { m.removeUnshared(s, files) }, m.publish)
	go m.forget(s)
	return s, nil
}

// reserve takes a slot for a start.
func (m *AgentManager) reserve(request StartRequest) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return ErrManagerClosed
	}
	if m.runningLocked()+m.pending >= MaxSessions {
		return ErrSessionLimit
	}
	if m.pendingWorkspaces == nil {
		m.pendingWorkspaces = make(map[string]int)
	}
	m.pendingWorkspaces[request.WorkspaceID]++
	m.pending++
	m.starting.Add(1)
	return nil
}

// releasePendingLocked gives back the slot reserve took.
func (m *AgentManager) releasePendingLocked(request StartRequest) {
	m.pending--
	m.pendingWorkspaces[request.WorkspaceID]--
	if m.pendingWorkspaces[request.WorkspaceID] <= 0 {
		delete(m.pendingWorkspaces, request.WorkspaceID)
	}
}

// UsesWorkspace reports whether a running session, or a start that has
// reserved its slot, belongs to the workspace.
func (m *AgentManager) UsesWorkspace(workspaceID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pendingWorkspaces[workspaceID] > 0 {
		return true
	}
	for _, s := range m.sessions {
		if s.WorkspaceID == workspaceID && !ended(s) {
			return true
		}
	}
	return false
}

// removeUnshared removes a session's files, except any that another live
// session also lists: two sessions never share a file, but a cleanup must
// not take one away if they ever did.
func (m *AgentManager) removeUnshared(s *Session, files []string) {
	m.mu.Lock()
	files = slices.DeleteFunc(slices.Clone(files), func(path string) bool {
		for _, other := range m.sessions {
			if other != s && !ended(other) && slices.Contains(other.tempFiles, path) {
				return true
			}
		}
		return false
	})
	m.mu.Unlock()
	removeTempFiles(files)
}

// forget drops a session from the map once it has ended and cleaned up.
func (m *AgentManager) forget(s *Session) {
	<-s.done
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions[s.ID] == s {
		delete(m.sessions, s.ID)
	}
	if m.current == s {
		m.current = nil
	}
}

// ended reports whether a session has exited. Its status turns Done before
// the exit event, so a session never shows as running after its exit.
func ended(s *Session) bool {
	select {
	case <-s.done:
		return true
	default:
		return s.Status() == Done
	}
}

func (m *AgentManager) runningLocked() int {
	n := 0
	for _, s := range m.sessions {
		if !ended(s) {
			n++
		}
	}
	return n
}

// Full reports whether Start would refuse with ErrSessionLimit.
func (m *AgentManager) Full() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.runningLocked()+m.pending >= MaxSessions
}

// Current is the latest started session while it runs; it does not fall back
// to an older one when the latest ends.
func (m *AgentManager) Current() *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.currentLocked()
}

func (m *AgentManager) currentLocked() *Session {
	if m.current != nil && ended(m.current) {
		m.current = nil
	}
	return m.current
}

// Find returns the running session with this id, or nil.
func (m *AgentManager) Find(id string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.sessions[id]
	if s == nil || ended(s) {
		return nil
	}
	return s
}

// List returns the running sessions, oldest first.
func (m *AgentManager) List() []*Session {
	list, _ := m.Snapshot()
	return list
}

// Snapshot returns the running sessions, oldest first, and the current one,
// both taken under one lock.
func (m *AgentManager) Snapshot() ([]*Session, *Session) {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		if !ended(s) {
			list = append(list, s)
		}
	}
	slices.SortFunc(list, func(a, b *Session) int { return cmp.Compare(a.seq, b.seq) })
	return list, m.currentLocked()
}

// Close ends every session and waits until each has removed its own files.
func (m *AgentManager) Close() {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	// A start in progress inserts its session before it finishes.
	m.starting.Wait()
	m.mu.Lock()
	sessions := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		sessions = append(sessions, s)
	}
	m.current = nil
	m.mu.Unlock()
	var wg sync.WaitGroup
	for _, s := range sessions {
		wg.Go(s.Stop)
	}
	wg.Wait()
}

// sessionTemp lists the session's own folders: the protection plan's (TMPDIR
// and settings) and the MCP env folder of an unprotected session.
func sessionTemp(request StartRequest) []string {
	var dirs []string
	if dir := request.Plan.SessionDir(); dir != "" {
		dirs = append(dirs, dir)
	}
	if request.EnvRoot != "" {
		dirs = append(dirs, request.EnvRoot)
	}
	return dirs
}
