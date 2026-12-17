package session

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// eventLog sorts manager events by session, so a test can wait on one
// session while keeping what the others sent.
type eventLog struct {
	t      *testing.T
	events <-chan Event
	output map[string]*strings.Builder
	exited map[string]Event
}

func newEventLog(t *testing.T, manager *AgentManager) *eventLog {
	return &eventLog{t: t, events: captureEvents(t, manager), output: map[string]*strings.Builder{}, exited: map[string]Event{}}
}

func (l *eventLog) next() {
	l.t.Helper()
	event := nextEvent(l.t, l.events)
	switch event.Kind {
	case PTYOutput:
		if l.output[event.SessionID] == nil {
			l.output[event.SessionID] = &strings.Builder{}
		}
		l.output[event.SessionID].Write(event.Data)
	case Exited:
		l.exited[event.SessionID] = event
	}
}

func (l *eventLog) text(id string) string {
	if b := l.output[id]; b != nil {
		return b.String()
	}
	return ""
}

func (l *eventLog) waitOutput(id, until string) {
	l.t.Helper()
	for !strings.Contains(l.text(id), until) {
		if e, ok := l.exited[id]; ok {
			l.t.Fatalf("session exited (%d) with output %q", e.Code, l.text(id))
		}
		l.next()
	}
}

func (l *eventLog) waitExit(id string) Event {
	l.t.Helper()
	for {
		if e, ok := l.exited[id]; ok {
			return e
		}
		l.next()
	}
}

const echoScript = "stty -echo; printf 'ready\\n'; while IFS= read -r line; do printf '%s:%s\\n' \"$NAME\" \"$line\"; done"

type namedShell struct {
	shellAdapter
	name string
}

func (a namedShell) Start(*Session) (LaunchSpec, error) {
	return LaunchSpec{Path: "/bin/sh", Args: []string{"-c", echoScript}, Env: []string{"NAME=" + a.name}}, nil
}

func TestTwoSessionsRunAtOnceAndStoppingOneLeavesTheOther(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	first, err := manager.Start(StartRequest{Dir: t.TempDir(), Agent: "a"}, namedShell{name: "one"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Start(StartRequest{Dir: t.TempDir(), Agent: "b"}, namedShell{name: "two"})
	if err != nil {
		t.Fatal(err)
	}
	log.waitOutput(first.ID, "ready\r\n")
	log.waitOutput(second.ID, "ready\r\n")
	if list := manager.List(); len(list) != 2 || list[0] != first || list[1] != second {
		t.Fatalf("list = %v; want first then second", list)
	}
	if manager.Current() != second {
		t.Fatal("current is not the latest started session")
	}

	if err := first.Input([]byte("to first\n")); err != nil {
		t.Fatal(err)
	}
	if err := second.Input([]byte("to second\n")); err != nil {
		t.Fatal(err)
	}
	log.waitOutput(first.ID, "one:to first\r\n")
	log.waitOutput(second.ID, "two:to second\r\n")
	if replay := string(first.Replay()); replay != log.text(first.ID) || strings.Contains(replay, "second") {
		t.Fatalf("first replay = %q", replay)
	}
	if replay := string(second.Replay()); replay != log.text(second.ID) || strings.Contains(replay, "first") {
		t.Fatalf("second replay = %q", replay)
	}

	if err := first.RequestStop(); err != nil {
		t.Fatal(err)
	}
	if exit := log.waitExit(first.ID); !exit.UserStopped {
		t.Fatalf("first exit = %+v", exit)
	}
	if _, ok := log.exited[second.ID]; ok {
		t.Fatal("stopping the first session ended the second")
	}
	if manager.Find(first.ID) != nil || manager.Find(second.ID) != second {
		t.Fatal("find after stopping the first session")
	}
	if list := manager.List(); len(list) != 1 || list[0] != second {
		t.Fatalf("list after stop = %v", list)
	}
	if err := second.Input([]byte("still here\n")); err != nil {
		t.Fatal(err)
	}
	log.waitOutput(second.ID, "two:still here\r\n")
}

func TestCurrentDoesNotFallBackToAnOlderSession(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	first, err := manager.Start(StartRequest{}, namedShell{name: "one"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Start(StartRequest{}, namedShell{name: "two"})
	if err != nil {
		t.Fatal(err)
	}
	if err := second.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(second.ID)
	if current := manager.Current(); current != nil {
		t.Fatalf("current = %v after the latest session ended; want none", current.ID)
	}
	if manager.Find(first.ID) != first {
		t.Fatal("first session is gone")
	}
}

func TestStartRefusesAtTheSessionCap(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	var sessions []*Session
	for range MaxSessions {
		s, err := manager.Start(StartRequest{}, shellAdapter{script: "exec /bin/sleep 30"})
		if err != nil {
			t.Fatal(err)
		}
		sessions = append(sessions, s)
	}
	if !manager.Full() {
		t.Fatal("manager is not full at the cap")
	}
	plan := planWithTemp(t)
	_, err := manager.Start(StartRequest{Plan: plan}, shellAdapter{script: "exit 0"})
	if !errors.Is(err, ErrSessionLimit) {
		t.Fatalf("err = %v; want ErrSessionLimit", err)
	}
	userErr, ok := AsUserError(err)
	if !ok || userErr.Code != "session_limit" || !strings.Contains(userErr.Message, "8개") {
		t.Fatalf("user error = %+v", userErr)
	}
	if _, err := os.Stat(plan.SessionDir()); !os.IsNotExist(err) {
		t.Fatalf("refused start kept its session folder: %v", err)
	}
	if len(manager.List()) != MaxSessions {
		t.Fatal("refused start changed the running sessions")
	}

	if err := sessions[0].RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(sessions[0].ID)
	if _, err := manager.Start(StartRequest{}, shellAdapter{script: "exec /bin/sleep 30"}); err != nil {
		t.Fatalf("start after one ended: %v", err)
	}
}

func TestEndingOneSessionRemovesOnlyItsFolders(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	firstPlan, secondPlan := planWithTemp(t), planWithTemp(t)
	first, err := manager.Start(StartRequest{Plan: firstPlan}, namedShell{name: "one"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Start(StartRequest{Plan: secondPlan}, namedShell{name: "two"})
	if err != nil {
		t.Fatal(err)
	}
	if err := first.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(first.ID)
	if _, err := os.Stat(firstPlan.SessionDir()); !os.IsNotExist(err) {
		t.Fatalf("ended session's folder still there: %v", err)
	}
	for _, dir := range []string{secondPlan.SessionDir(), secondPlan.TempDir()} {
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("running session's folder was removed: %v", err)
		}
	}
	if manager.Find(second.ID) != second {
		t.Fatal("second session stopped")
	}
}

func TestCloseEndsEverySessionAndRemovesTheirFolders(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	plans := []*sandbox.Plan{planWithTemp(t), planWithTemp(t), planWithTemp(t)}
	var ids []string
	for i, p := range plans {
		s, err := manager.Start(StartRequest{Plan: p}, namedShell{name: string(rune('a' + i))})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, s.ID)
	}
	closed := make(chan struct{})
	go func() {
		manager.Close()
		close(closed)
	}()
	for _, id := range ids {
		log.waitExit(id)
	}
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("close did not return")
	}
	for _, p := range plans {
		if _, err := os.Stat(p.SessionDir()); !os.IsNotExist(err) {
			t.Fatalf("session folder still there after close: %v", err)
		}
	}
	if len(manager.List()) != 0 || manager.Current() != nil {
		t.Fatal("sessions remain after close")
	}
}

func TestExclusiveResourceAllowsOneLiveSession(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	first, err := manager.Start(StartRequest{Exclusive: "env"}, namedShell{name: "one"})
	if err != nil {
		t.Fatal(err)
	}
	plan := planWithTemp(t)
	_, err = manager.Start(StartRequest{Exclusive: "env", Plan: plan}, namedShell{name: "two"})
	userErr, ok := AsUserError(err)
	if !errors.Is(err, ErrExclusiveBusy) || !ok || userErr.Code != "unprotected_session_busy" {
		t.Fatalf("second exclusive start = %v", err)
	}
	if _, err := os.Stat(plan.SessionDir()); !os.IsNotExist(err) {
		t.Fatalf("refused start kept its session folder: %v", err)
	}
	for _, key := range []string{"", "other"} {
		if _, err := manager.Start(StartRequest{Exclusive: key}, namedShell{name: "free"}); err != nil {
			t.Fatalf("start with key %q: %v", key, err)
		}
	}
	if err := first.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(first.ID)
	if _, err := manager.Start(StartRequest{Exclusive: "env"}, namedShell{name: "three"}); err != nil {
		t.Fatalf("exclusive start after the holder ended: %v", err)
	}
}

func TestFailedStartReleasesItsExclusiveResource(t *testing.T) {
	manager := &AgentManager{}
	captureEvents(t, manager)
	if _, err := manager.Start(StartRequest{Exclusive: "env"}, failingStart{}); err == nil {
		t.Fatal("failing adapter started")
	}
	if _, err := manager.Start(StartRequest{Exclusive: "env"}, namedShell{name: "one"}); err != nil {
		t.Fatalf("start after a failed one: %v", err)
	}
}

// fixedFile writes one file at a fixed path, like an adapter that shares a
// session file between sessions.
type fixedFile struct {
	namedShell
	path string
}

func (a fixedFile) Start(s *Session) (LaunchSpec, error) {
	spec, err := a.namedShell.Start(s)
	if err == nil {
		err = os.WriteFile(a.path, []byte(a.name), 0o600)
	}
	spec.TempFiles = []string{a.path}
	return spec, err
}

func TestCleanupKeepsAFileAnotherLiveSessionUses(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	shared := filepath.Join(t.TempDir(), "session-env.json")
	first, err := manager.Start(StartRequest{}, fixedFile{namedShell{name: "one"}, shared})
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Start(StartRequest{}, fixedFile{namedShell{name: "two"}, shared})
	if err != nil {
		t.Fatal(err)
	}
	if err := first.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(first.ID)
	if data, err := os.ReadFile(shared); err != nil || string(data) != "two" {
		t.Fatalf("live session's file after the other ended = %q, %v", data, err)
	}
	if err := second.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(second.ID)
	if _, err := os.Stat(shared); !os.IsNotExist(err) {
		t.Fatalf("file remained after its last session ended: %v", err)
	}
}

// heldStart blocks in Start until released, like an adapter reading a slow
// login shell.
type heldStart struct {
	namedShell
	entered chan struct{}
	release chan struct{}
}

func (a heldStart) Start(s *Session) (LaunchSpec, error) {
	close(a.entered)
	<-a.release
	return a.namedShell.Start(s)
}

func TestSlowStartDoesNotBlockOtherSessionsAndHoldsItsSlot(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	running, err := manager.Start(StartRequest{}, namedShell{name: "one"})
	if err != nil {
		t.Fatal(err)
	}
	log.waitOutput(running.ID, "ready\r\n")
	for range MaxSessions - 2 {
		if _, err := manager.Start(StartRequest{}, shellAdapter{script: "exec /bin/sleep 30"}); err != nil {
			t.Fatal(err)
		}
	}
	held := heldStart{namedShell{name: "slow"}, make(chan struct{}), make(chan struct{})}
	result := make(chan error, 1)
	go func() {
		_, err := manager.Start(StartRequest{}, held)
		result <- err
	}()
	<-held.entered

	quick := make(chan struct{})
	go func() {
		defer close(quick)
		if manager.Find(running.ID) != running || len(manager.List()) != MaxSessions-1 || manager.Current() == nil {
			t.Error("lookups during a slow start")
		}
		if err := running.Resize(90, 30); err != nil {
			t.Error(err)
		}
		if err := running.Input([]byte("during\n")); err != nil {
			t.Error(err)
		}
		running.Replay()
	}()
	select {
	case <-quick:
	case <-time.After(2 * time.Second):
		t.Fatal("another session's messages waited on a slow start")
	}
	log.waitOutput(running.ID, "one:during\r\n")

	if !manager.Full() {
		t.Fatal("the pending start does not count toward the cap")
	}
	if _, err := manager.Start(StartRequest{}, namedShell{name: "extra"}); !errors.Is(err, ErrSessionLimit) {
		t.Fatalf("start beside a pending one at the cap = %v", err)
	}
	close(held.release)
	if err := <-result; err != nil {
		t.Fatalf("slow start: %v", err)
	}
	if len(manager.List()) != MaxSessions {
		t.Fatal("slow start did not insert its session")
	}
}

func TestCloseWaitsForAStartInProgressAndEndsIt(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	held := heldStart{namedShell{name: "slow"}, make(chan struct{}), make(chan struct{})}
	started := make(chan *Session, 1)
	go func() {
		s, _ := manager.Start(StartRequest{}, held)
		started <- s
	}()
	<-held.entered
	closed := make(chan struct{})
	go func() {
		manager.Close()
		close(closed)
	}()
	time.Sleep(20 * time.Millisecond)
	close(held.release)
	s := <-started
	if s == nil {
		t.Fatal("start in progress failed")
	}
	log.waitExit(s.ID)
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("close did not return")
	}
}
