package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/workspace"
)

var palinurusEnvNames = []string{
	"PALINURUS_TOKEN", "PALINURUS_PORT", "PALINURUS_WORKSPACE_ID", "PALINURUS_SESSION_ID",
	"PALINURUS_CTL", "PALINURUS_CTL_SECRET", "PALINURUS_TASK",
}

func waitForFile(t *testing.T, path string) []byte {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if data, err := os.ReadFile(path); err == nil && len(data) > 0 {
			return data
		}
	}
	t.Fatalf("%s was not written", path)
	return nil
}

func TestClaudePresetPutsPalinurusValuesOnlyInMCPServerEnv(t *testing.T) {
	bin, capture := t.TempDir(), t.TempDir()
	fake := filepath.Join(bin, "claude")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.346 (Claude Code)"; exit 0; fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--mcp-config" ]; then cp "$2" "` + capture + `/mcp.json"; fi
  shift
done
env > "` + capture + `/env.tmp"
mv "` + capture + `/env.tmp" "` + capture + `/env"
printf '%s\n' "$@" > "` + capture + `/args"
exec /bin/sleep 30
`
	if err := os.WriteFile(fake, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	helperBin := filepath.Join(bin, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{
		{id: "claude", name: adapter.ClaudeName, adapter: adapter.Claude{BinaryPath: fake, HelperPath: helperBin}},
	}})
	const token = "host-test-token-value"
	c.send(map[string]any{
		"type": "start", "workspace_id": record.ID, "agent": "claude", "task_id": "task-42",
		"cols": 80, "rows": 24, "mcp": map[string]any{"port": 18749, "token": token},
	})
	started := c.receive("started")

	var file struct {
		MCPServers map[string]struct {
			Env map[string]string `json:"env"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(waitForFile(t, filepath.Join(capture, "mcp.json")), &file); err != nil {
		t.Fatal(err)
	}
	server, ok := file.MCPServers["palinurus"]
	if !ok {
		t.Fatalf("no palinurus server: %+v", file)
	}
	want := map[string]string{
		"PALINURUS_TOKEN": token, "PALINURUS_PORT": "18749", "PALINURUS_WORKSPACE_ID": record.ID,
		"PALINURUS_SESSION_ID": started.SessionID, "PALINURUS_TASK": "task-42",
	}
	for name, value := range want {
		if server.Env[name] != value {
			t.Fatalf("%s = %q; want %q", name, server.Env[name], value)
		}
	}
	if !strings.HasSuffix(server.Env["PALINURUS_CTL"], "/ctl") || len(server.Env["PALINURUS_CTL_SECRET"]) < 20 {
		t.Fatalf("missing control socket values: %v", server.Env)
	}
	if len(server.Env) != len(palinurusEnvNames) {
		t.Fatalf("env block has %d entries; want %d", len(server.Env), len(palinurusEnvNames))
	}

	cliEnv := string(waitForFile(t, filepath.Join(capture, "env")))
	cliArgs := string(waitForFile(t, filepath.Join(capture, "args")))
	for _, name := range palinurusEnvNames {
		if strings.Contains(cliEnv, name) || strings.Contains(cliArgs, name) {
			t.Fatalf("%s leaked to the CLI", name)
		}
		if value := server.Env[name]; strings.Contains(cliEnv, value) || strings.Contains(cliArgs, value) {
			t.Fatalf("value of %s leaked to the CLI", name)
		}
	}
}
