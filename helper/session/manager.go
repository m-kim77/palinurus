package session

import (
	"crypto/rand"
	"sync"

	"github.com/m-kim77/palinurus/helper/control"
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
}

type AgentManager struct {
	mu     sync.Mutex
	active *Session
	closed bool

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

func (m *AgentManager) Start(request StartRequest, adapter Adapter) (*Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, ErrManagerClosed
	}

	s := &Session{
		ID:           rand.Text(),
		StartRequest: request,
		adapter:      adapter,
		stop:         make(chan struct{}),
		done:         make(chan struct{}),
		status:       Running,
		output:       newOutputRing(),
	}
	ctl, err := listenControl()
	if err != nil {
		return nil, err
	}
	s.ctl = ctl
	launch := adapter.Start
	if request.Resume {
		launch = func(s *Session) (LaunchSpec, error) { return adapter.Resume(s, "") }
	}
	spec, err := launch(s)
	if err != nil {
		ctl.end()
		removeTempFiles(spec.TempFiles)
		return nil, err
	}
	if m.active != nil {
		m.active.Stop()
		m.active = nil
	}
	cmd, err := s.launch(spec)
	if err != nil {
		ctl.end()
		removeTempFiles(spec.TempFiles)
		return nil, err
	}
	m.active = s
	m.publish(Event{Kind: Started, SessionID: s.ID, WorkspaceID: s.WorkspaceID, Agent: s.Agent})
	s.run(cmd, spec.TempFiles, m.publish)
	return s, nil
}

func (m *AgentManager) Current() *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != nil {
		select {
		case <-m.active.done:
			m.active = nil
		default:
		}
	}
	return m.active
}

func (m *AgentManager) Find(id string) *Session {
	s := m.Current()
	if s != nil && s.ID == id {
		return s
	}
	return nil
}

func (m *AgentManager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = true
	if m.active != nil {
		m.active.Stop()
		m.active = nil
	}
}
