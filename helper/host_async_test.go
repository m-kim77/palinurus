package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/audit"
	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// holdingFolders blocks Choose until released and counts the calls.
type holdingFolders struct {
	started chan struct{}
	release chan string
}

func (f holdingFolders) Choose(ctx context.Context) (string, error) {
	f.started <- struct{}{}
	select {
	case dir := <-f.release:
		return dir, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
func (holdingFolders) Open(context.Context, string) error { return nil }

// slowDetectPreset blocks Detect until released, like a slow `--version`.
type slowDetectPreset struct {
	testPreset
	release chan struct{}
}

func (p slowDetectPreset) Detect() (session.Detection, error) {
	<-p.release
	return session.Detection{Installed: true, Version: "1.0"}, nil
}

func (c testClient) flood(frames int) {
	c.Helper()
	for range frames {
		c.send(map[string]any{"type": "audit", "action": "noise"})
	}
}

func (c testClient) requireRunning() {
	c.Helper()
	select {
	case err := <-c.done:
		c.Fatalf("helper exited: %v", err)
	default:
	}
}

func TestFolderDialogDoesNotBlockTheMessageLoop(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	folders := holdingFolders{started: make(chan struct{}, 4), release: make(chan string)}
	c := newTestClient(t, hostConfig{workspaces: store, folders: folders, audit: audit.New(filepath.Join(home, "a.jsonl"))})

	c.send(map[string]any{"type": "add_workspace", "name": "Slow", "mode": "developer"})
	<-folders.started
	c.flood(64) // far more than the 16-frame input queue

	c.send(map[string]any{"type": "add_workspace", "name": "Second", "mode": "developer"})
	busy := c.receive("error")
	if busy.Code != "folder_dialog_busy" || busy.Message == "" {
		t.Fatalf("second dialog reply = %+v", busy)
	}
	c.send(map[string]any{"type": "list_workspaces"})
	if list := c.receive("workspaces"); len(list.Workspaces) != 0 {
		t.Fatalf("list = %+v", list.Workspaces)
	}
	c.requireRunning()

	folders.release <- dir
	added := c.receive("workspaces")
	if len(added.Workspaces) != 1 || added.WorkspaceID != added.Workspaces[0].ID {
		t.Fatalf("added = %+v", added)
	}
	// The dialog is free again.
	c.send(map[string]any{"type": "add_workspace", "name": "Third", "mode": "developer"})
	select {
	case <-folders.started:
	case <-time.After(2 * time.Second):
		t.Fatal("dialog could not be opened again")
	}
}

func TestSlowDetectionDoesNotBlockTheMessageLoop(t *testing.T) {
	home := t.TempDir()
	preset := slowDetectPreset{testPreset{script: "exit 0"}, make(chan struct{})}
	c := newTestClient(t, hostConfig{
		workspaces: workspace.NewStore(workspace.DefaultPath(home), home),
		presets:    []agentPreset{{id: "fixture", name: "Fixture", adapter: preset}},
	})
	c.send(map[string]any{"type": "hello", "version": version})
	c.flood(64)
	c.send(map[string]any{"type": "list_workspaces"})
	c.receive("workspaces") // answered while hello's detection is still running
	c.requireRunning()

	close(preset.release)
	hello := c.receive("hello")
	if hello.Type != "hello" {
		t.Fatalf("hello = %+v", hello)
	}
}

func TestSlowStartDetectionKeepsLoopAndStartsOnce(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "developer", "slow")
	if err != nil {
		t.Fatal(err)
	}
	preset := slowDetectPreset{testPreset{script: "exec /bin/sleep 30"}, make(chan struct{})}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{{id: "fixture", name: "Fixture", adapter: preset}}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "fixture", "cols": 80, "rows": 24})
	c.flood(64)
	c.send(map[string]any{"type": "list_workspaces"})
	c.receive("workspaces")
	close(preset.release)
	c.receive("started")
	c.requireRunning()
}

func TestSessionExitAuditNamesAgentWorkspaceAndCode(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "developer", "audit")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "audit.jsonl")
	c := newTestClient(t, hostConfig{workspaces: store, audit: audit.New(path),
		presets: []agentPreset{{id: "fixture", adapter: testPreset{script: "exit 3"}}}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "fixture", "cols": 80, "rows": 24})
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		for _, line := range auditLines(t, path) {
			if line["action"] != "session_exited" {
				continue
			}
			details, _ := line["details"].(map[string]any)
			if line["workspace_id"] != record.ID || details["agent"] != "fixture" || details["exit_code"] != float64(3) {
				t.Fatalf("session_exited = %v", line)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	data, _ := os.ReadFile(path)
	t.Fatalf("no session_exited line in %s", data)
}
