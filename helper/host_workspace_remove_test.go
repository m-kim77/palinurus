package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

func addTestWorkspace(t *testing.T, client testClient, mode string) string {
	t.Helper()
	client.send(map[string]any{"type": "add_workspace", "name": "Project", "mode": mode})
	return client.receive("workspaces").WorkspaceID
}

func seedDataDir(t *testing.T, home, id string) string {
	t.Helper()
	dir := filepath.Join(filepath.Dir(workspace.DefaultPath(home)), "workspaces", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "history.db"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func newRemoveClient(t *testing.T) (testClient, string, string) {
	home, dir := t.TempDir(), t.TempDir()
	client := newTestClient(t, hostConfig{
		home: home, workspaces: workspace.NewStore(workspace.DefaultPath(home), home),
		folders: testFolders{dir: dir, opened: make(chan string, 1)},
		presets: []agentPreset{{id: "fixture", adapter: testPreset{script: "exec /bin/sleep 30"}}},
	})
	return client, home, dir
}

func TestRemoveWorkspaceDeletesOnlyApplicationSupportRecordsWhenAsked(t *testing.T) {
	client, home, folder := newRemoveClient(t)
	id := addTestWorkspace(t, client, "developer")
	data := seedDataDir(t, home, id)
	userFile := filepath.Join(folder, "keep.txt")
	if err := os.WriteFile(userFile, []byte("mine"), 0600); err != nil {
		t.Fatal(err)
	}
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": id, "delete_data": true})
	if list := client.receive("workspaces"); len(list.Workspaces) != 0 {
		t.Fatalf("list = %+v", list.Workspaces)
	}
	if _, err := os.Stat(data); !os.IsNotExist(err) {
		t.Fatalf("data folder still there: %v", err)
	}
	if _, err := os.Stat(userFile); err != nil {
		t.Fatalf("user file touched: %v", err)
	}
}

func TestRemoveWorkspaceKeepsRecordsByDefault(t *testing.T) {
	client, home, _ := newRemoveClient(t)
	id := addTestWorkspace(t, client, "developer")
	data := seedDataDir(t, home, id)
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": id})
	client.receive("workspaces")
	if _, err := os.Stat(data); err != nil {
		t.Fatalf("data folder removed without delete_data: %v", err)
	}
}

func TestRemoveWorkspaceDeleteDataLeavesAssistantFolderAlone(t *testing.T) {
	client, _, folder := newRemoveClient(t)
	id := addTestWorkspace(t, client, "assistant")
	memoryDir := filepath.Join(folder, "memory")
	if err := os.Mkdir(memoryDir, 0700); err != nil {
		t.Fatal(err)
	}
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": id, "delete_data": true})
	client.receive("workspaces")
	if _, err := os.Stat(memoryDir); err != nil {
		t.Fatalf("assistant memory removed: %v", err)
	}
}

func TestRemoveWorkspaceWithDataIsRefusedWhileItsSessionRuns(t *testing.T) {
	client, home, _ := newRemoveClient(t)
	id := addTestWorkspace(t, client, "developer")
	data := seedDataDir(t, home, id)
	client.send(map[string]any{"type": "start", "workspace_id": id, "agent": "fixture", "cols": 80, "rows": 24})
	client.receive("started")
	client.receive("activity")
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": id, "delete_data": true})
	if got := client.receive("error").Code; got != "workspace_in_use" {
		t.Fatalf("code = %q", got)
	}
	if _, err := os.Stat(data); err != nil {
		t.Fatalf("data removed: %v", err)
	}
	client.send(map[string]any{"type": "list_workspaces"})
	if list := client.receive("workspaces"); len(list.Workspaces) != 1 {
		t.Fatalf("workspace was removed: %+v", list.Workspaces)
	}
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": id})
	if list := client.receive("workspaces"); len(list.Workspaces) != 0 {
		t.Fatalf("plain remove while running failed: %+v", list.Workspaces)
	}
}

func TestRemoveWorkspaceReportsDataDeleteFailureAndStillSendsList(t *testing.T) {
	client, home, _ := newRemoveClient(t)
	id := addTestWorkspace(t, client, "developer")
	data := seedDataDir(t, home, id)
	parent := filepath.Dir(data)
	if err := os.Chmod(parent, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(parent, 0700) })
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": id, "delete_data": true})
	if got := client.receive("error").Code; got != "workspace_data_delete_failed" {
		t.Fatalf("code = %q", got)
	}
	if list := client.receive("workspaces"); len(list.Workspaces) != 0 {
		t.Fatalf("list = %+v", list.Workspaces)
	}
}

// blockedStartPreset holds sessions.Start inside the adapter until released.
type blockedStartPreset struct {
	testPreset
	entered, release chan struct{}
}

func (a blockedStartPreset) Start(s *session.Session) (session.LaunchSpec, error) {
	close(a.entered)
	<-a.release
	return a.testPreset.Start(s)
}

func TestRemoveWorkspaceDoesNotWaitForASlowStartAndStillGuardsItsData(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "developer", "slow")
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.Add(t.TempDir(), "developer", "other")
	if err != nil {
		t.Fatal(err)
	}
	blocked := blockedStartPreset{testPreset{script: "exec /bin/sleep 30"}, make(chan struct{}), make(chan struct{})}
	client := newTestClient(t, hostConfig{home: home, workspaces: store, presets: []agentPreset{{id: "slow", adapter: blocked}}})
	client.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "slow", "cols": 80, "rows": 24})
	<-blocked.entered

	// Another workspace is removed at once, while the start is still inside the adapter.
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": other.ID})
	if list := client.receive("workspaces"); len(list.Workspaces) != 1 {
		t.Fatalf("list = %+v", list.Workspaces)
	}
	// A workspace whose session is still starting counts as in use.
	data := seedDataDir(t, home, record.ID)
	client.send(map[string]any{"type": "remove_workspace", "workspace_id": record.ID, "delete_data": true})
	if got := client.receive("error").Code; got != "workspace_in_use" {
		t.Fatalf("code = %q", got)
	}
	if _, err := os.Stat(data); err != nil {
		t.Fatalf("data removed during a start: %v", err)
	}
	close(blocked.release)
	client.receive("started")
}

// The workspace is marked as soon as the start looks it up, before the CLI is
// detected, so deleting its data cannot slip in ahead of the session.
func TestRemoveWorkspaceDataIsRefusedWhileItsStartIsStillPreparing(t *testing.T) {
	c, slow, workspaceID := slowStartClient(t)
	c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "slow", "cols": 80, "rows": 24})
	c.flood(64) // the loop has moved on; the start is stuck in detection
	c.send(map[string]any{"type": "remove_workspace", "workspace_id": workspaceID, "delete_data": true})
	if got := receiveSkippingActivity(c, "error"); got.Code != "workspace_in_use" {
		t.Fatalf("reply = %+v", got)
	}
	close(slow.release)
	receiveSkippingActivity(c, "started")
	// Once the start is over the mark is gone: only the running session guards it.
	c.send(map[string]any{"type": "remove_workspace", "workspace_id": workspaceID, "delete_data": true})
	if got := receiveSkippingActivity(c, "error"); got.Code != "workspace_in_use" {
		t.Fatalf("reply = %+v", got)
	}
}
