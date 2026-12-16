package session

import (
	"bytes"
	"errors"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/sys/unix"
)

func TestOutputRing(t *testing.T) {
	output := newOutputRing()
	output.write(bytes.Repeat([]byte{'x'}, OutputLimit-1))
	output.write([]byte("abc"))
	want := append(bytes.Repeat([]byte{'x'}, OutputLimit-3), []byte("abc")...)
	if got := output.snapshot(); !bytes.Equal(got, want) {
		t.Fatalf("wrapped output length = %d, want %d", len(got), len(want))
	}
	output.write(append([]byte("discard"), want...))
	if got := output.snapshot(); !bytes.Equal(got, want) {
		t.Fatal("large write did not keep the newest bytes")
	}
}

type shellAdapter struct {
	PTYAdapter
	script string
}

func (a shellAdapter) Detect() (Detection, error)                      { return Detection{Installed: true}, nil }
func (a shellAdapter) Capabilities() Capabilities                      { return Capabilities{} }
func (a shellAdapter) ConfigureMcp(s *Session) (LaunchSpec, error)     { return a.Start(s) }
func (a shellAdapter) Resume(s *Session, _ string) (LaunchSpec, error) { return a.Start(s) }
func (a shellAdapter) Start(*Session) (LaunchSpec, error) {
	return LaunchSpec{Path: "/bin/sh", Args: []string{"-c", a.script}}, nil
}

func captureEvents(t *testing.T, manager *AgentManager) chan Event {
	t.Helper()
	events := make(chan Event, 64)
	t.Cleanup(manager.Subscribe(func(event Event) { events <- event }))
	t.Cleanup(manager.Close)
	return events
}

func nextEvent(t *testing.T, events <-chan Event) Event {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for a session event")
		return Event{}
	}
}

func collectOutput(t *testing.T, events <-chan Event, until string) string {
	t.Helper()
	var output strings.Builder
	for !strings.Contains(output.String(), until) {
		event := nextEvent(t, events)
		switch event.Kind {
		case PTYOutput:
			output.Write(event.Data)
		case Exited:
			t.Fatalf("process exited (%d) with output %q", event.Code, output.String())
		}
	}
	return output.String()
}

func TestPTYResizeInputAndReplay(t *testing.T) {
	manager := &AgentManager{}
	one := captureEvents(t, manager)
	two := captureEvents(t, manager)
	s, err := manager.Start(StartRequest{Dir: t.TempDir(), Cols: 80, Rows: 24}, shellAdapter{
		script: "stty -echo; printf 'ready\n'; IFS= read -r line; stty size; printf 'echo:%s\n' \"$line\"",
	})
	if err != nil {
		t.Fatal(err)
	}
	collectOutput(t, one, "ready\r\n")
	collectOutput(t, two, "ready\r\n")
	if err := s.Resize(101, 35); err != nil {
		t.Fatal(err)
	}
	if err := s.Input([]byte("test input\n")); err != nil {
		t.Fatal(err)
	}
	got := collectOutput(t, one, "echo:test input\r\n")
	if !strings.Contains(got, "35 101\r\n") {
		t.Fatalf("output after resize: %q", got)
	}
	if replay := string(s.Replay()); replay != "ready\r\n"+got {
		t.Fatalf("replay = %q; live = %q", replay, got)
	}
	if event := nextEvent(t, one); event.Kind != Exited || event.Code != 0 {
		t.Fatalf("exit = %+v", event)
	}
}

func TestReplacementStopsPreviousProcessGroup(t *testing.T) {
	manager := &AgentManager{}
	events := captureEvents(t, manager)
	first, err := manager.Start(StartRequest{}, shellAdapter{
		script: "trap 'exit 42' HUP; (trap '' HUP; exec /bin/sleep 30) & printf '%s\n' \"$!\"; wait",
	})
	if err != nil {
		t.Fatal(err)
	}
	output := collectOutput(t, events, "\r\n")
	pid, err := strconv.Atoi(strings.TrimSpace(output))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = unix.Kill(pid, unix.SIGKILL) })
	second, err := manager.Start(StartRequest{}, shellAdapter{script: "printf 'replacement\n'; exec /bin/sleep 30"})
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID || manager.Current() != second || manager.Find(first.ID) != nil {
		t.Fatal("manager did not replace the session")
	}
	if event := nextEvent(t, events); event.Kind != Exited || event.SessionID != first.ID || event.Code != 42 {
		t.Fatalf("old exit before replacement = %+v", event)
	}
	if event := nextEvent(t, events); event.Kind != Started || event.SessionID != second.ID {
		t.Fatalf("replacement started = %+v", event)
	}
}

func TestReplacementKillsBackgroundChildInProcessGroup(t *testing.T) {
	manager := &AgentManager{}
	events := captureEvents(t, manager)
	_, err := manager.Start(StartRequest{}, shellAdapter{
		script: "(trap '' HUP; exec /bin/sleep 30) & printf '%s\n' \"$!\"; wait",
	})
	if err != nil {
		t.Fatal(err)
	}
	output := collectOutput(t, events, "\r\n")
	pid, err := strconv.Atoi(strings.TrimSpace(output))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = unix.Kill(pid, unix.SIGKILL) })

	if _, err := manager.Start(StartRequest{}, shellAdapter{script: "printf 'next\n'; exec /bin/sleep 30"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if unix.Kill(pid, 0) == unix.ESRCH {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("background child %d survived session replacement", pid)
}

func TestActivityUsesQuietWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		events := make(chan Event, 8)
		output := make(chan []byte)
		exited := make(chan int)
		s := &Session{ID: "test", output: newOutputRing(), done: make(chan struct{})}
		go s.stream(output, exited, func(event Event) { events <- event })
		if event := <-events; event.Status != Running {
			t.Fatalf("initial activity = %v", event.Status)
		}
		time.Sleep(29 * time.Second)
		output <- []byte("reset")
		if event := <-events; event.Kind != PTYOutput {
			t.Fatalf("activity during initial output = %+v", event)
		}
		time.Sleep(29 * time.Second)
		synctest.Wait()
		if len(events) != 0 {
			t.Fatal("activity did not stay busy for 30 seconds after output")
		}
		time.Sleep(time.Second)
		if event := <-events; event.Status != Idle {
			t.Fatalf("idle activity = %+v", event)
		}
		output <- []byte("again")
		if event := <-events; event.Status != Running {
			t.Fatalf("resumed activity = %+v", event)
		}
		if got := <-events; string(got.Data) != "again" {
			t.Errorf("resumed data = %+v", got)
		}
		close(output)
		exited <- 0
		<-s.done
	})
}

func TestExitedEventCarriesWorkspaceAndAgent(t *testing.T) {
	manager := &AgentManager{}
	events := captureEvents(t, manager)
	if _, err := manager.Start(StartRequest{Dir: t.TempDir(), WorkspaceID: "ws-9", Agent: "fixture"}, shellAdapter{script: "exit 7"}); err != nil {
		t.Fatal(err)
	}
	for {
		event := nextEvent(t, events)
		if event.Kind != Exited {
			continue
		}
		if event.WorkspaceID != "ws-9" || event.Agent != "fixture" || event.Code != 7 {
			t.Fatalf("exited event = %+v", event)
		}
		return
	}
}

func TestClosedManagerRefusesToStart(t *testing.T) {
	manager := &AgentManager{}
	manager.Close()
	if _, err := manager.Start(StartRequest{Dir: t.TempDir()}, shellAdapter{script: "exit 0"}); !errors.Is(err, ErrManagerClosed) {
		t.Fatalf("err = %v; want ErrManagerClosed", err)
	}
}
