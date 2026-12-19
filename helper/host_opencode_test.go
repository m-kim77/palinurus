package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// startOpenCodeInAssistantFolder starts a fake opencode, whose `debug agents`
// prints agents, in an assistant workspace holding files, and returns the
// first reply.
func startOpenCodeInAssistantFolder(t *testing.T, agents string, files map[string]string, extra map[string]any) wireReply {
	t.Helper()
	bin := t.TempDir()
	listing := filepath.Join(bin, "agents.json")
	if err := os.WriteFile(listing, []byte(agents), 0o600); err != nil {
		t.Fatal(err)
	}
	fake := filepath.Join(bin, "opencode")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = \"--version\" ]; then echo 2.5.1; exit 0; fi\n" +
		"if [ \"$1\" = debug ] && [ \"$2\" = agents ]; then cat '" + listing + "'; exit 0; fi\n" +
		"exec /bin/sleep 30\n"
	if err := os.WriteFile(fake, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	home, dir := t.TempDir(), t.TempDir()
	for rel, content := range files {
		path := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "assistant", "personal")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, folders: testFolders{dir: dir}, presets: []agentPreset{
		{id: "opencode", name: "OpenCode", adapter: adapter.GenericCLI{Profile: adapter.OpenCodeProfile, BinaryPath: fake,
			HelperPath: "/bin/true", Home: t.TempDir(), TempDir: t.TempDir()}},
	}})
	c.send(map[string]any{"type": "init_workspace", "workspace_id": record.ID, "tools": []map[string]string{}, "agent": "opencode"})
	start := map[string]any{"type": "start", "workspace_id": record.ID, "agent": "opencode", "cols": 80, "rows": 24,
		"mcp": map[string]any{"port": 18749, "token": "t"}}
	for key, value := range extra {
		start[key] = value
	}
	c.send(start)
	return c.receiveAny()
}

const hostAgentsAsk = `[{"id":"build","permissions":[{"action":"*","resource":"*","effect":"allow"},{"action":"shell","resource":"*","effect":"ask"}]}]`

func TestOpenCodeAssistantStartsWhenEveryAgentAsks(t *testing.T) {
	if got := startOpenCodeInAssistantFolder(t, hostAgentsAsk, nil, nil); got.Type != "started" {
		t.Fatalf("reply = %+v", got)
	}
}

func TestOpenCodeAssistantStartIsRefusedWhenAnAgentRunsTheShell(t *testing.T) {
	allows := `[{"id":"mine","permissions":[{"action":"shell","resource":"*","effect":"allow"}]}]`
	got := startOpenCodeInAssistantFolder(t, allows, nil, nil)
	if got.Type != "error" || got.Code != "assistant_shell_not_asking" {
		t.Fatalf("reply = %+v", got)
	}
	got = startOpenCodeInAssistantFolder(t, "Usage: opencode", nil, nil)
	if got.Type != "error" || got.Code != "assistant_permission_unverified" {
		t.Fatalf("an agent list that cannot be read must refuse: %+v", got)
	}
}

func TestOpenCodeAssistantStartKeepsTheFolderChecks(t *testing.T) {
	got := startOpenCodeInAssistantFolder(t, hostAgentsAsk, map[string]string{"opencode.json": "{}"}, nil)
	if got.Type != "error" || got.Code != "protection_needs_confirm" {
		t.Fatalf("project settings must ask first: %+v", got)
	}
	got = startOpenCodeInAssistantFolder(t, hostAgentsAsk, map[string]string{".opencode/plugin/p.ts": ""}, map[string]any{"confirm_partial": true})
	if got.Type != "error" || got.Code != "workspace_runs_code" {
		t.Fatalf("a folder that makes OpenCode run its code must be refused: %+v", got)
	}
}
