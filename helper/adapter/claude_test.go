package adapter

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
)

func writeFakeClaude(t *testing.T, dir, body string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "claude")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestClaudeCapabilities(t *testing.T) {
	caps := Claude{}.Capabilities()
	if caps.Tier != "full" {
		t.Fatalf("tier = %q; want full", caps.Tier)
	}
	if !slices.Contains(caps.Modes, "assistant") || !slices.Contains(caps.Modes, "developer") {
		t.Fatalf("modes = %v; want assistant and developer", caps.Modes)
	}
}

func TestClaudeDetectFromPATHAndKnownLocations(t *testing.T) {
	pathBin := t.TempDir()
	expectedFromPath := writeFakeClaude(t, pathBin, `if [ "$1" = "--version" ]; then echo "2.1.346 (Claude Code)"; exit 0; fi`)
	home := t.TempDir()

	t.Setenv("PATH", pathBin)
	adapter := Claude{Home: home, SearchDirs: []string{filepath.Join(home, ".local", "bin")}}
	det, err := adapter.Detect()
	if err != nil {
		t.Fatal(err)
	}
	realExpected, _ := filepath.EvalSymlinks(expectedFromPath)
	realGot, _ := filepath.EvalSymlinks(det.Path)
	if !det.Installed || realGot != realExpected || det.Version != "2.1.346" {
		t.Fatalf("detect from PATH = %+v (want path %q, version 2.1.346)", det, expectedFromPath)
	}

	// Simulate Chrome's minimal Native Messaging PATH where claude is not on PATH
	// and must be discovered in a known installation folder.
	t.Setenv("PATH", t.TempDir())
	detMissing, err := adapter.Detect()
	if err != nil || detMissing.Installed {
		t.Fatalf("detect when missing = %+v, %v; want Installed=false, nil", detMissing, err)
	}

	knownBin := filepath.Join(home, ".local", "bin")
	expectedKnown := writeFakeClaude(t, knownBin, `echo "2.2.0-beta.1 (Claude Code)"`)
	detKnown, err := adapter.Detect()
	if err != nil {
		t.Fatal(err)
	}
	realKnown, _ := filepath.EvalSymlinks(expectedKnown)
	realGotKnown, _ := filepath.EvalSymlinks(detKnown.Path)
	if !detKnown.Installed || realGotKnown != realKnown || detKnown.Version != "2.2.0-beta.1" {
		t.Fatalf("detect from known dir = %+v (want path %q, version 2.2.0-beta.1)", detKnown, expectedKnown)
	}
}

type mcpConfigFile struct {
	MCPServers map[string]struct {
		Type    string            `json:"type"`
		Command string            `json:"command"`
		Args    []string          `json:"args"`
		Timeout int               `json:"timeout"`
		Env     map[string]string `json:"env"`
	} `json:"mcpServers"`
}

func argValue(t *testing.T, args []string, flag string) string {
	t.Helper()
	for i, arg := range args {
		if arg == flag && i+1 < len(args) {
			return args[i+1]
		}
		if after, ok := strings.CutPrefix(arg, flag+"="); ok {
			return after
		}
	}
	t.Fatalf("flag %s not found in args %v", flag, args)
	return ""
}

func TestClaudeLaunchSpecIsolatesSevenEnvVarsAndPreservesExistingMCP(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeFakeClaude(t, binDir, `echo "2.1.346 (Claude Code)"`)
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()

	c := Claude{
		BinaryPath: claudeBin,
		HelperPath: helperBin,
	}
	const (
		secretToken   = "tok_9f8e7d6c5b4a_secret"
		controlSecret = "ctl_secret_123456789"
		controlSocket = "/tmp/palinurus-ctl-test/ctl.sock"
	)

	spec, err := c.BuildLaunchSpec(LaunchParams{
		Mode: "assistant",
		MCPEnv: map[string]string{
			"PALINURUS_PORT":         "18741",
			"PALINURUS_TOKEN":        secretToken,
			"PALINURUS_WORKSPACE_ID": "ws-assistant-1",
			"PALINURUS_SESSION_ID":   "sess-abc-123",
			"PALINURUS_CTL":          controlSocket,
			"PALINURUS_CTL_SECRET":   controlSecret,
			"PALINURUS_TASK":         "task-move-01",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, f := range spec.TempFiles {
			_ = os.Remove(f)
		}
	})

	if spec.RawTerminal {
		t.Fatal("Claude PTY must not enable RawTerminal before TUI startup")
	}

	// Token, secrets, and PALINURUS_* variables must never appear in CLI args or CLI process env.
	joinedArgs := strings.Join(spec.Args, " ")
	for _, forbidden := range []string{
		secretToken,
		controlSecret,
		controlSocket,
		"PALINURUS_",
		"--strict-mcp-config",
		"--dangerously-skip-permissions",
		"--allow-dangerously-skip-permissions",
		"--yolo",
		"bypassPermissions",
	} {
		if strings.Contains(joinedArgs, forbidden) {
			t.Fatalf("args %v leaked or included forbidden string %q", spec.Args, forbidden)
		}
	}
	for _, envEntry := range spec.Env {
		if strings.Contains(envEntry, "PALINURUS_") || strings.Contains(envEntry, secretToken) || strings.Contains(envEntry, controlSecret) {
			t.Fatalf("CLI process env %q leaked Palinurus secret or env var", envEntry)
		}
	}

	mcpPath := argValue(t, spec.Args, "--mcp-config")
	promptPath := argValue(t, spec.Args, "--append-system-prompt-file")
	if !slices.Contains(spec.TempFiles, mcpPath) || !slices.Contains(spec.TempFiles, promptPath) {
		t.Fatalf("TempFiles = %v; want %q and %q", spec.TempFiles, mcpPath, promptPath)
	}

	for _, tmp := range []string{mcpPath, promptPath} {
		info, err := os.Stat(tmp)
		if err != nil {
			t.Fatalf("stat %s: %v", tmp, err)
		}
		if perm := info.Mode().Perm(); perm != 0600 {
			t.Fatalf("%s mode = %04o; want 0600", tmp, perm)
		}
	}

	rawMCP, err := os.ReadFile(mcpPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsed mcpConfigFile
	if err := json.Unmarshal(rawMCP, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.MCPServers) != 1 {
		t.Fatalf("mcpServers keys = %v; want only palinurus", parsed.MCPServers)
	}
	srv, ok := parsed.MCPServers["palinurus"]
	if !ok {
		t.Fatal("missing palinurus server in mcpServers")
	}
	if srv.Command != helperBin || !slices.Equal(srv.Args, []string{"mcp"}) {
		t.Fatalf("server command/args = %q %v; want %q [mcp]", srv.Command, srv.Args, helperBin)
	}
	if srv.Timeout < 600_000 {
		t.Fatalf("server timeout = %d; want >= 600000ms for 10-minute human wait (#36)", srv.Timeout)
	}

	wantEnv := map[string]string{
		"PALINURUS_TOKEN":        secretToken,
		"PALINURUS_PORT":         "18741",
		"PALINURUS_WORKSPACE_ID": "ws-assistant-1",
		"PALINURUS_SESSION_ID":   "sess-abc-123",
		"PALINURUS_CTL":          controlSocket,
		"PALINURUS_CTL_SECRET":   controlSecret,
		"PALINURUS_TASK":         "task-move-01",
	}
	if len(srv.Env) != len(wantEnv) {
		t.Fatalf("server env (%d) = %v; want 7 vars %v", len(srv.Env), srv.Env, wantEnv)
	}
	for k, v := range wantEnv {
		if srv.Env[k] != v {
			t.Fatalf("env[%s] = %q; want %q", k, srv.Env[k], v)
		}
	}

	promptBytes, err := os.ReadFile(promptPath)
	if err != nil {
		t.Fatal(err)
	}
	promptText := string(promptBytes)
	for _, needle := range []string{"데이터", "AGENTS.md", "task_", "ask_page", "개인 비서", "ask_user_info"} {
		if !strings.Contains(promptText, needle) {
			t.Fatalf("assistant upper prompt missing %q:\n%s", needle, promptText)
		}
	}

	// Developer mode prompt and omitted optional PALINURUS_TASK, with zero workspace files touched.
	devAdapter := c
	devSession := &session.Session{
		ID: "sess-dev-1",
		StartRequest: session.StartRequest{
			MCP:         session.MCPEndpoint{Port: 18741, Token: secretToken},
			WorkspaceID: "ws-dev-1",
			Mode:        "developer",
			Dir:         workDir,
		},
	}
	devSpec, err := devAdapter.Start(devSession)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, f := range devSpec.TempFiles {
			_ = os.Remove(f)
		}
	})
	devMCPPath := argValue(t, devSpec.Args, "--mcp-config")
	rawDevMCP, err := os.ReadFile(devMCPPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsedDev mcpConfigFile
	if err := json.Unmarshal(rawDevMCP, &parsedDev); err != nil {
		t.Fatal(err)
	}
	devEnv := parsedDev.MCPServers["palinurus"].Env
	if _, hasTask := devEnv["PALINURUS_TASK"]; hasTask {
		t.Fatalf("empty TaskID should omit PALINURUS_TASK, got %v", devEnv)
	}
	if devEnv["PALINURUS_WORKSPACE_ID"] != "ws-dev-1" || devEnv["PALINURUS_SESSION_ID"] != "sess-dev-1" {
		t.Fatalf("session fields not propagated to MCP env: %v", devEnv)
	}
	devPromptBytes, err := os.ReadFile(argValue(t, devSpec.Args, "--append-system-prompt-file"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(devPromptBytes), "개발") {
		t.Fatalf("developer prompt missing developer role:\n%s", devPromptBytes)
	}
	entries, err := os.ReadDir(workDir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("developer workspace dir had files created: %v, %v", entries, err)
	}
}

func TestClaudeResumeFlagsAndValidation(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeFakeClaude(t, binDir, `echo "2.1.346 (Claude Code)"`)
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}

	c := Claude{BinaryPath: claudeBin, HelperPath: helperBin}
	s := &session.Session{
		ID:           "sess-1",
		StartRequest: session.StartRequest{MCP: session.MCPEndpoint{Port: 18741, Token: "tok-resume"}, WorkspaceID: "ws-1", Mode: "developer", Dir: t.TempDir()},
	}

	contSpec, err := c.Resume(s, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range contSpec.TempFiles {
		_ = os.Remove(f)
	}
	if !slices.Contains(contSpec.Args, "--continue") {
		t.Fatalf("Resume with empty sessionID should pass --continue, got %v", contSpec.Args)
	}

	resSpec, err := c.Resume(s, "550e8400-e29b-41d4-a716-446655440000")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range resSpec.TempFiles {
		_ = os.Remove(f)
	}
	if got := argValue(t, resSpec.Args, "--resume"); got != "550e8400-e29b-41d4-a716-446655440000" {
		t.Fatalf("Resume sessionID = %q", got)
	}

	if badSpec, err := c.Resume(s, "--dangerously-skip-permissions"); err == nil {
		for _, f := range badSpec.TempFiles {
			_ = os.Remove(f)
		}
		t.Fatal("Resume accepted flag-like sessionID")
	}
}

func TestClaudeSessionLifecycleCleansUpTempFiles(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeFakeClaude(t, binDir, `
if [ "$1" = "--version" ]; then
  echo "2.1.346 (Claude Code)"
  exit 0
fi
leaked=$(env | grep '^PALINURUS_' || true)
if [ -n "$leaked" ]; then
  printf 'LEAK:%s\n' "$leaked"
  exit 2
fi
mcp=""
prompt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mcp-config) mcp="$2"; shift 2 ;;
    --mcp-config=*) mcp="${1#*=}"; shift ;;
    --append-system-prompt-file) prompt="$2"; shift 2 ;;
    --append-system-prompt-file=*) prompt="${1#*=}"; shift ;;
    *) shift ;;
  esac
done
printf 'FILES:%s|%s\n' "$mcp" "$prompt"
exec /bin/sleep 30
`)
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}

	c := Claude{BinaryPath: claudeBin, HelperPath: helperBin}

	var manager session.AgentManager
	t.Cleanup(manager.Close)
	events := make(chan session.Event, 32)
	t.Cleanup(manager.Subscribe(func(ev session.Event) { events <- ev }))

	started, err := manager.Start(session.StartRequest{
		MCP:         session.MCPEndpoint{Port: 18741, Token: "tok-lifecycle"},
		WorkspaceID: "ws-life",
		Mode:        "assistant",
		Dir:         t.TempDir(),
		Agent:       ClaudeID,
		Cols:        80,
		Rows:        24,
	}, c)
	if err != nil {
		t.Fatal(err)
	}

	var out strings.Builder
	deadline := time.After(3 * time.Second)
	for !strings.Contains(out.String(), "\n") {
		select {
		case ev := <-events:
			if ev.Kind == session.PTYOutput {
				out.Write(ev.Data)
			} else if ev.Kind == session.Exited {
				t.Fatalf("unexpected exit (%d): %q", ev.Code, out.String())
			}
		case <-deadline:
			t.Fatalf("timed out waiting for FILES output; got %q", out.String())
		}
	}

	line := strings.TrimSpace(out.String())
	if strings.Contains(line, "LEAK:") {
		t.Fatalf("PALINURUS_* leaked into CLI process env: %q", line)
	}
	idx := strings.Index(line, "FILES:")
	if idx < 0 {
		t.Fatalf("missing FILES line in %q", line)
	}
	parts := strings.Split(strings.TrimSpace(line[idx+len("FILES:"):]), "|")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		t.Fatalf("unexpected FILES parts: %v", parts)
	}
	mcpFile, promptFile := parts[0], parts[1]

	// Both temp files must exist while the session is running.
	for _, p := range []string{mcpFile, promptFile} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("temp file %s missing during running session: %v", p, err)
		}
	}
	if status := c.Status(started); status != session.Running && status != session.Idle {
		t.Fatalf("status while active = %q", status)
	}

	if err := c.Stop(started); err != nil {
		t.Fatal(err)
	}
	if status := c.Status(started); status != session.Done {
		t.Fatalf("status after stop = %q; want %q", status, session.Done)
	}

	// Both temp files must be deleted after the session ends.
	for _, p := range []string{mcpFile, promptFile} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("temp file %s still exists after session stop: %v", p, err)
		}
	}
}

func TestClaudeDetectKeepsInstalledWhenVersionCheckTimesOut(t *testing.T) {
	previous := detectTimeout
	detectTimeout = 200 * time.Millisecond
	t.Cleanup(func() { detectTimeout = previous })

	bin := t.TempDir()
	path := writeFakeClaude(t, bin, `exec sleep 5`)
	t.Setenv("PATH", bin)

	det, err := Claude{Home: t.TempDir(), SearchDirs: []string{t.TempDir()}}.Detect()
	if err != nil {
		t.Fatal(err)
	}
	if !det.Installed || det.Path == "" || det.Version != "" {
		t.Fatalf("detect with slow --version = %+v; want Installed with path %q and empty version", det, path)
	}
}

func TestClaudeLaunchSpecDisablesMCPAutoBackground(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeFakeClaude(t, binDir, `echo "2.1.346 (Claude Code)"`)
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}
	c := Claude{BinaryPath: claudeBin, HelperPath: helperBin}
	mcpEnv := map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}
	want := "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0"

	cases := map[string]LaunchParams{
		"fresh":    {Mode: "developer", MCPEnv: mcpEnv},
		"continue": {Mode: "developer", MCPEnv: mcpEnv, Continue: true},
		"resume":   {Mode: "developer", MCPEnv: mcpEnv, ResumeSessionID: "550e8400-e29b-41d4-a716-446655440000"},
	}
	for name, params := range cases {
		t.Run(name+" sets it when unset", func(t *testing.T) {
			t.Setenv("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS", "")
			if err := os.Unsetenv("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS"); err != nil {
				t.Fatal(err)
			}
			spec, err := c.BuildLaunchSpec(params)
			if err != nil {
				t.Fatal(err)
			}
			for _, f := range spec.TempFiles {
				_ = os.Remove(f)
			}
			if !slices.Contains(spec.Env, want) {
				t.Fatalf("Env = %v, want %q", spec.Env, want)
			}
			for _, e := range spec.Env {
				if strings.HasPrefix(e, "PALINURUS_") {
					t.Fatalf("PALINURUS_ value leaked into CLI env: %q", e)
				}
			}
		})
		t.Run(name+" keeps the user's value", func(t *testing.T) {
			t.Setenv("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS", "300000")
			spec, err := c.BuildLaunchSpec(params)
			if err != nil {
				t.Fatal(err)
			}
			for _, f := range spec.TempFiles {
				_ = os.Remove(f)
			}
			for _, e := range spec.Env {
				if strings.HasPrefix(e, "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=") {
					t.Fatalf("Env overrides the user's value: %v", spec.Env)
				}
			}
		})
	}
}

// Claude Code 2.1 can start in its auto mode, where a classifier approves tools
// no allow, ask or deny rule names. Assistant sessions pin the default mode the
// start check requires; developer sessions keep the user's own choice.
func TestClaudeAssistantSessionsPinTheDefaultPermissionMode(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeFakeClaude(t, binDir, `echo "2.1.346 (Claude Code)"`)
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}
	c := Claude{BinaryPath: claudeBin, HelperPath: helperBin}
	mcpEnv := map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}
	pinned := func(args []string) bool {
		i := slices.Index(args, "--permission-mode")
		return i >= 0 && i+1 < len(args) && args[i+1] == "default"
	}
	for name, tc := range map[string]struct {
		params LaunchParams
		pin    bool
	}{
		"assistant fresh":    {LaunchParams{Mode: "assistant", MCPEnv: mcpEnv}, true},
		"assistant continue": {LaunchParams{Mode: "assistant", MCPEnv: mcpEnv, Continue: true}, true},
		"assistant resume":   {LaunchParams{Mode: "assistant", MCPEnv: mcpEnv, ResumeSessionID: "550e8400-e29b-41d4-a716-446655440000"}, true},
		"developer fresh":    {LaunchParams{Mode: "developer", MCPEnv: mcpEnv}, false},
	} {
		spec, err := c.BuildLaunchSpec(tc.params)
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range spec.TempFiles {
			_ = os.Remove(f)
		}
		if pinned(spec.Args) != tc.pin || slices.Contains(spec.Args, "--permission-mode") != tc.pin {
			t.Errorf("%s: args = %v; pinned default mode wanted = %v", name, spec.Args, tc.pin)
		}
	}
}

// A protected session keeps the files Claude Code reads at launch in its
// settings folder, which no CLI sandbox opens; older sessions keep the
// helper temp root.
func TestClaudeLaunchFilesGoToTheSessionSettingsFolder(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeFakeClaude(t, binDir, `echo "2.1.346 (Claude Code)"`)
	helperBin := filepath.Join(binDir, "palinurus-helper")
	if err := os.WriteFile(helperBin, []byte("#!/bin/sh\n"), 0755); err != nil {
		t.Fatal(err)
	}
	tempRoot, configDir := t.TempDir(), t.TempDir()
	c := Claude{BinaryPath: claudeBin, HelperPath: helperBin, TempDir: tempRoot}
	mcpEnv := map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "tok"}
	plan := sandbox.Build(nil, false, sandbox.SessionDirs{Temp: t.TempDir(), Config: configDir, MCP: t.TempDir()}, sandbox.Denies{})
	// Protect writes the checked settings the launch passes on.
	writeClaudeChecked(t, configDir, claudeSettings{})

	for _, tc := range []struct {
		name string
		plan *sandbox.Plan
		dir  string
	}{{"protected", plan, configDir}, {"old session", nil, tempRoot}} {
		spec, err := c.BuildLaunchSpec(LaunchParams{Mode: "developer", MCPEnv: mcpEnv, Plan: tc.plan})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			for _, f := range spec.TempFiles {
				_ = os.Remove(f)
			}
		})
		mcp := spec.Args[slices.Index(spec.Args, "--mcp-config")+1]
		prompt := spec.Args[slices.Index(spec.Args, "--append-system-prompt-file")+1]
		for _, path := range []string{mcp, prompt} {
			if filepath.Dir(path) != tc.dir {
				t.Errorf("%s: %s is not in %s", tc.name, path, tc.dir)
			}
		}
	}
}

func TestClaudeClassicTranscriptBinding(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	bin := writeFakeClaude(t, dir, "exit 0")
	c := Claude{Home: dir, TempDir: dir, ConfigDir: dir}
	seen := map[string]bool{}
	for _, cont := range []bool{false, false, true} {
		spec, err := c.BuildLaunchSpec(LaunchParams{Mode: "developer", WorkDir: dir, HelperPath: bin, Continue: cont, MCPEnv: map[string]string{"PALINURUS_PORT": "18741", "PALINURUS_TOKEN": "fake-test-token"}})
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for i, arg := range spec.Args {
			if arg == "--session-id" {
				ids = append(ids, spec.Args[i+1])
			}
		}
		if cont {
			if len(ids) > 0 || spec.Transcript != nil {
				t.Fatal("unbound continue")
			}
		} else {
			if len(ids) != 1 || seen[ids[0]] || spec.Transcript == nil {
				t.Fatal("expected a fresh bound conversation")
			}
			seen[ids[0]] = true
		}
	}
}
