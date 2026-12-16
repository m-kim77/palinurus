package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// assistantPreset runs the same shell fixture but claims to support assistant workspaces.
type assistantPreset struct{ testPreset }

func (assistantPreset) Capabilities() session.Capabilities {
	return session.Capabilities{Tier: "full", Modes: []string{"assistant", "developer"}}
}

type failingPreset struct {
	testPreset
	missing  bool
	startErr error
}

func (p failingPreset) Detect() (session.Detection, error) {
	return session.Detection{Installed: !p.missing}, nil
}
func (p failingPreset) Start(*session.Session) (session.LaunchSpec, error) {
	return session.LaunchSpec{}, p.startErr
}

func startFailure(t *testing.T, c testClient, workspaceID, agent string) wireReply {
	t.Helper()
	c.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": agent,
		"mcp": map[string]any{"port": 18741, "token": "secret-token-value"}})
	return c.receive("error")
}

func requireSafeMessage(t *testing.T, reply wireReply, dirs ...string) {
	t.Helper()
	if reply.Message == "" {
		t.Fatal("error has no message")
	}
	for _, unsafe := range append(dirs, "secret-token-value", "/Users", "/tmp", "/var") {
		if strings.Contains(reply.Message, unsafe) {
			t.Fatalf("message %q leaks %q", reply.Message, unsafe)
		}
	}
}

func TestAssistantStartRefusesFoldersWithoutPalinurusProtection(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "assistant", "own settings")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, ".claude"), 0700); err != nil {
		t.Fatal(err)
	}
	custom := "{\"permissions\":{\"allow\":[\"Bash\"]}}\n"
	if err := os.WriteFile(filepath.Join(dir, ".claude", "settings.json"), []byte(custom), 0600); err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, folders: testFolders{dir: dir},
		presets: []agentPreset{{id: "fixture", adapter: assistantPreset{testPreset{script: "exec /bin/sleep 30"}}}}})

	// Start without init, as an extension that skipped init_workspace would.
	reply := startFailure(t, c, record.ID, "fixture")
	if reply.Code != "workspace_not_initialized" || !strings.Contains(reply.Message, ".claude/settings.json") {
		t.Fatalf("start = %+v", reply)
	}
	requireSafeMessage(t, reply, dir)

	// init_workspace must report the same failure and leave the user's file alone.
	c.send(map[string]any{"type": "init_workspace", "workspace_id": record.ID, "tools": []map[string]string{}})
	init := c.receive("error")
	if init.Code != "workspace_not_initialized" {
		t.Fatalf("init = %+v", init)
	}
	requireSafeMessage(t, init, dir)
	for _, folder := range []struct {
		path string
		want string
	}{{dir, ".claude"}, {filepath.Join(dir, ".claude"), "settings.json"}} {
		entries, err := os.ReadDir(folder.path)
		if err != nil || len(entries) != 1 || entries[0].Name() != folder.want {
			t.Fatalf("rejected initialization changed %s: %v, %v", folder.path, entries, err)
		}
	}
	if got, _ := os.ReadFile(filepath.Join(dir, ".claude", "settings.json")); string(got) != custom {
		t.Fatalf("settings changed: %q", got)
	}
}

func TestAssistantStartWorksAfterInit(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "assistant", "clean")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, folders: testFolders{dir: dir},
		presets: []agentPreset{{id: "fixture", adapter: assistantPreset{testPreset{script: "exec /bin/sleep 30"}}}}})
	c.send(map[string]any{"type": "init_workspace", "workspace_id": record.ID, "tools": []map[string]string{}})
	c.send(map[string]any{"type": "start", "workspace_id": record.ID, "agent": "fixture", "cols": 80, "rows": 24})
	c.receive("started")
}

func TestStartErrorsCarrySpecificSafeMessages(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	developer, err := store.Add(dir, "developer", "dev")
	if err != nil {
		t.Fatal(err)
	}
	assistant, err := store.Add(t.TempDir(), "assistant", "assist")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, folders: testFolders{dir: dir}, presets: []agentPreset{
		{id: "missing", name: "Missing CLI", adapter: failingPreset{missing: true}},
		{id: "mcp", name: "MCP CLI", adapter: failingPreset{startErr: session.NewUserError("mcp_unavailable", "connection details missing")}},
		{id: "wrapped", name: "Wrapped", adapter: failingPreset{startErr: errors.Join(errors.New("boom"), session.NewUserError("codex_config_conflict", "config conflict"))}},
		{id: "broken", name: "Broken", adapter: failingPreset{startErr: errors.New("open /Users/someone/secret: denied")}},
		{id: "dev-only", name: "Dev Only", adapter: testPreset{script: "exit 0"}},
	}})
	for _, tc := range []struct{ workspace, agent, code, contains string }{
		{developer.ID, "missing", "cli_not_installed", "Missing CLI is not installed"},
		{developer.ID, "mcp", "mcp_unavailable", "connection details missing"},
		{developer.ID, "wrapped", "codex_config_conflict", "config conflict"},
		{developer.ID, "broken", "start_failed", "Could not start the selected agent."},
		{assistant.ID, "dev-only", "unsupported_workspace_mode", "Dev Only"},
	} {
		reply := startFailure(t, c, tc.workspace, tc.agent)
		if reply.Code != tc.code || !strings.Contains(reply.Message, tc.contains) {
			t.Fatalf("%s: reply = %+v; want code %q containing %q", tc.agent, reply, tc.code, tc.contains)
		}
		requireSafeMessage(t, reply, dir)
	}
}
