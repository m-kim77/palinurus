package adapter

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/session"
)

func TestGenericCLIAgyWritesSecretFreeConfigAndPrivateSessionEnv(t *testing.T) {
	home := t.TempDir()
	tempDir := t.TempDir()
	bin := writeFakeGenericBinary(t, "agy", "1.5.32")
	helper := writeFakeGenericBinary(t, "palinurus-helper", "0.1.3")

	cfgPath := filepath.Join(home, AgyProfile.ConfigRelPath)
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	initial := `{"mcpServers":{"other":{"command":"/usr/bin/true","args":["--ok"]}}}`
	if err := os.WriteFile(cfgPath, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	g := GenericCLI{Profile: AgyProfile, BinaryPath: bin, HelperPath: helper, Home: home, TempDir: tempDir}
	spec, err := g.BuildLaunchSpec(LaunchParams{
		MCPEnv: map[string]string{
			"PALINURUS_TOKEN":        "super-secret-token-1234567890",
			"PALINURUS_PORT":         "18741",
			"PALINURUS_SESSION_ID":   "sess-1",
			"PALINURUS_WORKSPACE_ID": "ws-1",
			"PALINURUS_CTL":          "/tmp/ctl.sock",
			"PALINURUS_CTL_SECRET":   "ctl-secret-xyz",
		},
	})
	if err != nil {
		t.Fatalf("BuildLaunchSpec failed: %v", err)
	}
	defer removeAll(spec.TempFiles)

	for _, kv := range spec.Env {
		if strings.Contains(kv, "super-secret-token") || strings.Contains(kv, "ctl-secret-xyz") {
			t.Fatalf("secret leaked into CLI env: %q", kv)
		}
	}
	for _, arg := range spec.Args {
		if strings.Contains(arg, "super-secret-token") || strings.Contains(arg, "ctl-secret-xyz") {
			t.Fatalf("secret leaked into CLI args: %q", arg)
		}
	}

	rawCfg, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawCfg), "super-secret-token") || strings.Contains(string(rawCfg), "ctl-secret-xyz") {
		t.Fatalf("secret leaked into mcp_config.json: %s", rawCfg)
	}
	var parsed struct {
		MCPServers map[string]struct {
			Command  string   `json:"command"`
			Args     []string `json:"args"`
			Disabled bool     `json:"disabled"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(rawCfg, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.MCPServers["other"].Command != "/usr/bin/true" {
		t.Fatalf("other server not preserved: %+v", parsed.MCPServers["other"])
	}
	pal := parsed.MCPServers["palinurus"]
	if pal.Command != helper || !slices.Equal(pal.Args, []string{"mcp"}) || pal.Disabled {
		t.Fatalf("unexpected palinurus entry: %+v", pal)
	}

	wantFile := filepath.Join(tempDir, sessionEnvFileName)
	if !slices.Contains(spec.TempFiles, wantFile) {
		t.Fatalf("TempFiles = %v, want %q", spec.TempFiles, wantFile)
	}
	info, err := os.Stat(wantFile)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("session-env.json mode = %o, want 0600", info.Mode().Perm())
	}
}

func TestGenericCLIOpenCodeFormat(t *testing.T) {
	home := t.TempDir()
	tempDir := t.TempDir()
	bin := writeFakeGenericBinary(t, "opencode", "opencode v0.4.2")
	helper := writeFakeGenericBinary(t, "palinurus-helper", "0.1.3")

	g := GenericCLI{Profile: OpenCodeProfile, BinaryPath: bin, HelperPath: helper, Home: home, TempDir: tempDir}
	spec, err := g.BuildLaunchSpec(LaunchParams{
		MCPEnv:          map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"},
		ResumeSessionID: "sess-99",
	})
	if err != nil {
		t.Fatalf("BuildLaunchSpec failed: %v", err)
	}
	defer removeAll(spec.TempFiles)

	if !slices.Equal(spec.Args, []string{"--standalone", "--session", "sess-99"}) {
		t.Fatalf("args = %v, want [--standalone --session sess-99]", spec.Args)
	}

	rawCfg, err := os.ReadFile(filepath.Join(home, OpenCodeProfile.ConfigRelPath))
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		MCP map[string]struct {
			Type    string   `json:"type"`
			Command []string `json:"command"`
			Enabled bool     `json:"enabled"`
		} `json:"mcp"`
	}
	if err := json.Unmarshal(rawCfg, &parsed); err != nil {
		t.Fatal(err)
	}
	pal := parsed.MCP["palinurus"]
	if pal.Type != "local" || !slices.Equal(pal.Command, []string{helper, "mcp"}) || !pal.Enabled {
		t.Fatalf("unexpected opencode entry: %+v", pal)
	}
}

func TestGenericCLIRejectsInvalidMCPConfig(t *testing.T) {
	home := t.TempDir()
	cfgPath := filepath.Join(home, AgyProfile.ConfigRelPath)
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, []byte("{not valid json"), 0o600); err != nil {
		t.Fatal(err)
	}

	g := GenericCLI{
		Profile:    AgyProfile,
		BinaryPath: writeFakeGenericBinary(t, "agy", "1.5.32"),
		HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home:       home,
		TempDir:    t.TempDir(),
	}
	_, err := g.BuildLaunchSpec(LaunchParams{
		MCPEnv: map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"},
	})
	userErr, ok := session.AsUserError(err)
	if !ok || userErr.Code != "cli_config_invalid" {
		t.Fatalf("err = %v, want user error cli_config_invalid", err)
	}
}

func TestGenericCLIDetectAndResumeFlags(t *testing.T) {
	bin := writeFakeGenericBinary(t, "agy", "1.5.32")
	g := GenericCLI{
		Profile:    AgyProfile,
		BinaryPath: bin,
		HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home:       t.TempDir(),
		TempDir:    t.TempDir(),
	}
	det, err := g.Detect()
	if err != nil {
		t.Fatal(err)
	}
	if !det.Installed || det.Version != "1.5.32" {
		t.Fatalf("detection = %+v, want Installed=true Version=1.5.32", det)
	}

	baseEnv := map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"}
	contSpec, err := g.BuildLaunchSpec(LaunchParams{MCPEnv: baseEnv, Continue: true})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(contSpec.TempFiles)
	if !slices.Equal(contSpec.Args, []string{"--continue"}) {
		t.Fatalf("continue args = %v, want [--continue]", contSpec.Args)
	}

	resSpec, err := g.BuildLaunchSpec(LaunchParams{MCPEnv: baseEnv, ResumeSessionID: "conv-123"})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(resSpec.TempFiles)
	if !slices.Equal(resSpec.Args, []string{"--conversation", "conv-123"}) {
		t.Fatalf("resume args = %v, want [--conversation conv-123]", resSpec.Args)
	}
}

func writeFakeGenericBinary(t *testing.T, name, ver string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	body := "#!/bin/sh\necho " + ver + "\n"
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestGenericCLIProtectedSessionWritesSessionEnvToItsMCPFolder(t *testing.T) {
	helperRoot, mcpDir := t.TempDir(), t.TempDir()
	g := GenericCLI{
		Profile:    OpenCodeProfile,
		BinaryPath: writeFakeGenericBinary(t, "opencode", "2.5.1"),
		HelperPath: writeFakeGenericBinary(t, "palinurus-helper", "0.1.3"),
		Home:       t.TempDir(),
		TempDir:    helperRoot,
	}
	spec, err := g.BuildLaunchSpec(LaunchParams{
		MCPEnv:        map[string]string{"PALINURUS_TOKEN": "tok", "PALINURUS_PORT": "18741"},
		SessionEnvDir: mcpDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(mcpDir, sessionEnvFileName)
	if !slices.Equal(spec.TempFiles, []string{want}) {
		t.Fatalf("TempFiles = %v; want %s", spec.TempFiles, want)
	}
	if info, err := os.Stat(want); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("session-env.json: %v, %v", info, err)
	}
	if entries, _ := os.ReadDir(helperRoot); len(entries) != 0 {
		t.Fatalf("helper root got %v", entries)
	}
}
