package session

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

type failingStart struct{ shellAdapter }

func (failingStart) Start(*Session) (LaunchSpec, error) {
	return LaunchSpec{}, errors.New("adapter failed")
}

func planWithTemp(t *testing.T) *sandbox.Plan {
	t.Helper()
	root := filepath.Join(t.TempDir(), "pal-s-1-abcdef")
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c")}
	for _, dir := range []string{dirs.Temp, dirs.Config} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return sandbox.Build(nil, false, dirs, sandbox.Denies{})
}

func TestSessionTempRemovedWhenStartFails(t *testing.T) {
	for _, tc := range []struct {
		name    string
		closed  bool
		adapter Adapter
	}{
		{"adapter error", false, failingStart{}},
		{"bad launch path", false, relativeLaunch{}},
		{"closed manager", true, shellAdapter{script: "exit 0"}},
	} {
		manager := &AgentManager{}
		if tc.closed {
			manager.Close()
		}
		plan := planWithTemp(t)
		if _, err := manager.Start(StartRequest{Dir: t.TempDir(), Plan: plan}, tc.adapter); err == nil {
			t.Fatalf("%s: started", tc.name)
		}
		if _, err := os.Stat(plan.SessionDir()); !os.IsNotExist(err) {
			t.Fatalf("%s: session folder still there: %v", tc.name, err)
		}
		manager.Close()
	}
}

type relativeLaunch struct{ shellAdapter }

func (relativeLaunch) Start(*Session) (LaunchSpec, error) { return LaunchSpec{Path: "sh"}, nil }

func TestSessionTempIsTMPDIRAndRemovedAtExit(t *testing.T) {
	manager := &AgentManager{}
	events := captureEvents(t, manager)
	plan := planWithTemp(t)
	protection := sandbox.Decide(sandbox.Support{})
	_, err := manager.Start(StartRequest{Dir: t.TempDir(), Plan: plan, Protection: protection},
		shellAdapter{script: `printf '%s\n' "$TMPDIR"; exit 0`})
	if err != nil {
		t.Fatal(err)
	}
	if started := nextEvent(t, events); started.Kind != Started || started.Protection.Level != sandbox.LevelOrange {
		t.Fatalf("started = %+v", started)
	}
	if got := collectOutput(t, events, "\n"); got != plan.TempDir()+"\r\n" {
		t.Fatalf("TMPDIR = %q; want %q", got, plan.TempDir())
	}
	for event := nextEvent(t, events); event.Kind != Exited; event = nextEvent(t, events) {
	}
	if _, err := os.Stat(plan.SessionDir()); !os.IsNotExist(err) {
		t.Fatalf("session folder still there after exit: %v", err)
	}
}
