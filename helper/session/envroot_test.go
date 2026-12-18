package session

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const printDirScript = "stty -echo; printf 'dir:%s\\n' \"$PALINURUS_SESSION_DIR\"; while IFS= read -r line; do :; done"

type printDirShell struct{ shellAdapter }

func (printDirShell) Start(*Session) (LaunchSpec, error) {
	return LaunchSpec{Path: "/bin/sh", Args: []string{"-c", printDirScript}}, nil
}

func makeEnvRoot(t *testing.T) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "pal-s-1-abcdef")
	if err := os.MkdirAll(filepath.Join(root, "m"), 0o700); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestEnvRootIsGivenToTheCLIAndRemovedWithTheSession(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	rootA, rootB := makeEnvRoot(t), makeEnvRoot(t)
	a, err := manager.Start(StartRequest{EnvRoot: rootA}, printDirShell{})
	if err != nil {
		t.Fatal(err)
	}
	b, err := manager.Start(StartRequest{EnvRoot: rootB}, printDirShell{})
	if err != nil {
		t.Fatal(err)
	}
	log.waitOutput(a.ID, "dir:"+rootA)
	log.waitOutput(b.ID, "dir:"+rootB)
	if strings.Contains(log.text(a.ID), rootB) || strings.Contains(log.text(b.ID), rootA) {
		t.Fatal("a session was given another session's folder")
	}
	if err := a.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(a.ID)
	if _, err := os.Stat(rootA); !os.IsNotExist(err) {
		t.Fatalf("ended session kept its folder: %v", err)
	}
	if _, err := os.Stat(rootB); err != nil {
		t.Fatalf("the other session lost its folder: %v", err)
	}
}

func TestNoEnvRootMeansNoSessionDirVariable(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	t.Setenv("PALINURUS_SESSION_DIR", "/inherited")
	s, err := manager.Start(StartRequest{}, printDirShell{})
	if err != nil {
		t.Fatal(err)
	}
	log.waitOutput(s.ID, "dir:\r\n")
}

func TestEnvRootRemovedWhenStartFails(t *testing.T) {
	manager := &AgentManager{}
	captureEvents(t, manager)
	root := makeEnvRoot(t)
	if _, err := manager.Start(StartRequest{EnvRoot: root}, failingStart{}); err == nil {
		t.Fatal("failing adapter started")
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("failed start kept its folder: %v", err)
	}
}

func TestUsesWorkspaceCoversPendingAndRunningStarts(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	if manager.UsesWorkspace("w1") {
		t.Fatal("empty manager uses a workspace")
	}
	s, err := manager.Start(StartRequest{WorkspaceID: "w1"}, namedShell{name: "one"})
	if err != nil {
		t.Fatal(err)
	}
	if !manager.UsesWorkspace("w1") || manager.UsesWorkspace("w2") {
		t.Fatal("running session's workspace not reported")
	}
	if err := s.RequestStop(); err != nil {
		t.Fatal(err)
	}
	log.waitExit(s.ID)
	if manager.UsesWorkspace("w1") {
		t.Fatal("ended session still uses its workspace")
	}
}

type blockedStart struct {
	shellAdapter
	entered, release chan struct{}
}

func (a blockedStart) Start(s *Session) (LaunchSpec, error) {
	close(a.entered)
	<-a.release
	return a.shellAdapter.Start(s)
}

func TestUsesWorkspaceSeesAStartThatIsStillLaunching(t *testing.T) {
	manager := &AgentManager{}
	log := newEventLog(t, manager)
	slow := blockedStart{shellAdapter: shellAdapter{script: echoScript}, entered: make(chan struct{}), release: make(chan struct{})}
	type result struct {
		s   *Session
		err error
	}
	done := make(chan result, 1)
	go func() {
		s, err := manager.Start(StartRequest{WorkspaceID: "w1"}, slow)
		done <- result{s, err}
	}()
	<-slow.entered
	if !manager.UsesWorkspace("w1") {
		t.Fatal("a start that reserved its slot is not reported")
	}
	close(slow.release)
	res := <-done
	if res.err != nil {
		t.Fatal(res.err)
	}
	if !manager.UsesWorkspace("w1") {
		t.Fatal("started session not reported")
	}
	_ = res.s.RequestStop()
	log.waitExit(res.s.ID)
}
