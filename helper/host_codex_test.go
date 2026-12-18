package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/transport"
	"github.com/m-kim77/palinurus/helper/workspace"
)

const userCodexConfig = "model = \"x\"\n\n[mcp_servers.other]\ncommand = \"/bin/echo\"\n"

func TestMain(m *testing.M) {
	// A non-absolute SHELL disables login shell lookup in the in-process host.
	if err := os.Setenv("SHELL", "disabled-in-tests"); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

func TestCodexPresetWritesPalinurusServerOnlyToTemporaryConfig(t *testing.T) {
	bin, capture, realCodex := t.TempDir(), t.TempDir(), t.TempDir()
	fake := filepath.Join(bin, "codex")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.177.1"; exit 0; fi
if [ "$1" = "--help" ]; then exit 0; fi
cp "$CODEX_HOME/config.toml" "` + capture + `/config.toml"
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
	userConfig := filepath.Join(realCodex, "config.toml")
	if err := os.WriteFile(userConfig, []byte(userCodexConfig), 0600); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "developer", "project")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{
		{id: "codex", name: adapter.CodexName, adapter: adapter.Codex{
			BinaryPath: fake, HelperPath: helperBin, CodexHome: realCodex, TempDir: t.TempDir(),
		}},
	}})
	const token = "host-test-token-value"
	c.send(map[string]any{
		"type": "start", "workspace_id": record.ID, "agent": "codex", "task_id": "task-42",
		"cols": 80, "rows": 24, "mcp": map[string]any{"port": 18749, "token": token},
	})
	started := c.receive("started")

	config := string(waitForFile(t, filepath.Join(capture, "config.toml")))
	if !strings.HasPrefix(config, userCodexConfig) || !strings.Contains(config, "[mcp_servers.other]") {
		t.Fatalf("existing MCP config not preserved:\n%s", config)
	}
	want := map[string]string{
		"PALINURUS_TOKEN": token, "PALINURUS_PORT": "18749", "PALINURUS_WORKSPACE_ID": record.ID,
		"PALINURUS_SESSION_ID": started.SessionID, "PALINURUS_TASK": "task-42",
	}
	section := config[len(userCodexConfig):]
	if !strings.Contains(section, "[mcp_servers.palinurus]") || !strings.Contains(section, `args = ["mcp"]`) {
		t.Fatalf("no palinurus server:\n%s", section)
	}
	for name, value := range want {
		if !strings.Contains(section, name+` = "`+value+`"`) {
			t.Fatalf("%s = %q missing from generated config", name, value)
		}
	}
	for _, name := range []string{"PALINURUS_CTL", "PALINURUS_CTL_SECRET"} {
		if !strings.Contains(section, name+" = ") {
			t.Fatalf("%s missing from generated config", name)
		}
	}
	if got := strings.Count(section, "PALINURUS_"); got != len(palinurusEnvNames) {
		t.Fatalf("%d PALINURUS_ entries; want %d", got, len(palinurusEnvNames))
	}

	cliEnv := string(waitForFile(t, filepath.Join(capture, "env")))
	cliArgs := string(waitForFile(t, filepath.Join(capture, "args")))
	if strings.Contains(cliEnv, "PALINURUS_") || strings.Contains(cliArgs, "PALINURUS_") || strings.Contains(cliEnv, token) || strings.Contains(cliArgs, token) {
		t.Fatalf("palinurus values leaked to the CLI:\n%s\n%s", cliEnv, cliArgs)
	}
	if data, _ := os.ReadFile(userConfig); string(data) != userCodexConfig {
		t.Fatalf("user's config.toml changed: %q", data)
	}

	var tempHome string
	for _, line := range strings.Split(cliEnv, "\n") {
		if v, ok := strings.CutPrefix(line, "CODEX_HOME="); ok {
			tempHome = v
		}
	}
	if tempHome == "" || tempHome == realCodex {
		t.Fatalf("CODEX_HOME = %q", tempHome)
	}
	c.send(map[string]any{"type": "stop", "session_id": started.SessionID})
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(tempHome); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("temporary CODEX_HOME %s was not removed", tempHome)
		}
	}
}

func TestDeveloperOnlyAgentsAreRefusedInAssistantWorkspaces(t *testing.T) {
	bin := t.TempDir()
	fake := filepath.Join(bin, "agy")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\necho 1.6.0\n"), 0755); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(t.TempDir(), "assistant", "personal")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, presets: []agentPreset{
		{id: "agy", name: "agy", adapter: adapter.GenericCLI{Profile: adapter.AgyProfile, BinaryPath: fake, HelperPath: "/bin/true", TempDir: t.TempDir()}},
	}})
	c.send(map[string]any{
		"type": "start", "workspace_id": record.ID, "agent": "agy",
		"mcp": map[string]any{"port": 18749, "token": "t"},
	})
	if got := c.receive("error").Code; got != "unsupported_workspace_mode" {
		t.Fatalf("code = %q", got)
	}
}

// startCodexInAssistantFolder starts a fake codex in an assistant workspace
// that holds the given files and returns the first reply.
func startCodexInAssistantFolder(t *testing.T, files map[string]string, extra map[string]any) wireReply {
	t.Helper()
	bin := t.TempDir()
	fake := filepath.Join(bin, "codex")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"codex-cli 0.177.1\"; exit 0; fi\nif [ \"$1\" = \"--help\" ]; then exit 0; fi\nexec /bin/sleep 30\n"), 0755); err != nil {
		t.Fatal(err)
	}
	home, dir := t.TempDir(), t.TempDir()
	for rel, content := range files {
		path := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	store := workspace.NewStore(workspace.DefaultPath(home), home)
	record, err := store.Add(dir, "assistant", "personal")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: store, folders: testFolders{dir: dir}, presets: []agentPreset{
		{id: "codex", name: adapter.CodexName, adapter: adapter.Codex{BinaryPath: fake, HelperPath: "/bin/true", TempDir: t.TempDir(), CodexHome: t.TempDir()}},
	}})
	c.send(map[string]any{"type": "init_workspace", "workspace_id": record.ID, "tools": []map[string]string{}, "agent": "codex"})
	start := map[string]any{"type": "start", "workspace_id": record.ID, "agent": "codex", "cols": 80, "rows": 24,
		"mcp": map[string]any{"port": 18749, "token": "t"}}
	for key, value := range extra {
		start[key] = value
	}
	c.send(start)
	return c.receiveAny()
}

func TestCodexAssistantStartNeedsNoClaudeFiles(t *testing.T) {
	if got := startCodexInAssistantFolder(t, nil, nil); got.Type != "started" {
		t.Fatalf("reply = %+v", got)
	}
}

func TestCodexAssistantStartAsksBeforeUsingProjectSettingsAndRefusesHooks(t *testing.T) {
	got := startCodexInAssistantFolder(t, map[string]string{".codex/rules/a.rules": ""}, nil)
	if got.Type != "error" || got.Code != "protection_needs_confirm" {
		t.Fatalf("project settings must ask first: %+v", got)
	}
	if got := startCodexInAssistantFolder(t, map[string]string{".codex/rules/a.rules": ""}, map[string]any{"confirm_partial": true}); got.Type != "started" {
		t.Fatalf("a confirmed start must go on: %+v", got)
	}
	got = startCodexInAssistantFolder(t, map[string]string{".codex/hooks.json": "{}"}, map[string]any{"confirm_partial": true})
	if got.Type != "error" || got.Code != "workspace_runs_code" {
		t.Fatalf("a folder that makes Codex run hooks must be refused, confirmation or not: %+v", got)
	}
}

// receiveAny reads the next reply whatever its type.
func (c testClient) receiveAny() wireReply {
	c.Helper()
	frame, err := transport.Read(c.out)
	if err != nil {
		c.Fatal(err)
	}
	var reply wireReply
	if err := json.Unmarshal(frame, &reply); err != nil {
		c.Fatalf("reply = %s, %v", frame, err)
	}
	return reply
}
