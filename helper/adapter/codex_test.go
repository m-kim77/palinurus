package adapter

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/session"
)

const existingCodexConfig = "model = \"x\"\n\n[mcp_servers.other]\ncommand = \"/bin/echo\"\nargs = [\"hi\"]\n\n[projects.\"/tmp/p\"]\ntrust_level = \"trusted\"\n"

func codexMCPEnv() map[string]string {
	return map[string]string{
		"PALINURUS_TOKEN": "tok\"en\\secret", "PALINURUS_PORT": "18749",
		"PALINURUS_WORKSPACE_ID": "ws-1", "PALINURUS_SESSION_ID": "sess-1",
		"PALINURUS_CTL": "/tmp/palinurus-x/ctl", "PALINURUS_CTL_SECRET": "ctl-secret-value-0123456789",
		"PALINURUS_TASK": "task-42",
	}
}

func newCodexFixture(t *testing.T) (Codex, string) {
	t.Helper()
	bin := writeFakeCLI(t, t.TempDir(), "codex", `echo "codex-cli 0.177.1"`)
	realHome := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(realHome, "config.toml"), []byte(existingCodexConfig), 0600))
	must(os.WriteFile(filepath.Join(realHome, "auth.json"), []byte("{}"), 0600))
	must(os.MkdirAll(filepath.Join(realHome, "sessions"), 0700))
	return Codex{BinaryPath: bin, HelperPath: "/opt/palinurus/helper", CodexHome: realHome, TempDir: t.TempDir()}, realHome
}

// The tier is only a label: the mode follows Modes (decision 2-1).
func TestCodexCapabilitiesAreExperimentalAndOfferBothModes(t *testing.T) {
	caps := Codex{}.Capabilities()
	if caps.Tier != "experimental" || !slices.Equal(caps.Modes, []string{"developer", "assistant"}) {
		t.Fatalf("caps = %+v; want experimental, developer and assistant", caps)
	}
}

func TestCodexDetectReportsVersion(t *testing.T) {
	c, _ := newCodexFixture(t)
	det, err := c.Detect()
	if err != nil || !det.Installed || det.Version != "0.177.1" {
		t.Fatalf("detect = %+v, %v", det, err)
	}
	t.Setenv("PATH", t.TempDir())
	missing, err := Codex{Home: t.TempDir(), SearchDirs: []string{t.TempDir()}}.Detect()
	if err != nil || missing.Installed {
		t.Fatalf("missing = %+v, %v", missing, err)
	}
}

func TestCodexLaunchSpecKeepsSecretsOutOfArgvAndEnvAndPreservesUserConfig(t *testing.T) {
	c, realHome := newCodexFixture(t)
	var spec session.LaunchSpec
	spec.MCPEnv = codexMCPEnv()
	got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: spec.MCPEnv})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(got.TempFiles)

	for _, arg := range got.Args {
		for name, value := range spec.MCPEnv {
			if strings.Contains(arg, value) || strings.Contains(arg, name) {
				t.Fatalf("argv leaks %s: %q", name, arg)
			}
		}
	}
	var codexHome string
	for _, kv := range got.Env {
		for name, value := range spec.MCPEnv {
			if strings.Contains(kv, value) || strings.Contains(kv, name) {
				t.Fatalf("env leaks %s: %q", name, kv)
			}
		}
		if v, ok := strings.CutPrefix(kv, "CODEX_HOME="); ok {
			codexHome = v
		}
	}
	if codexHome == "" || codexHome == realHome || !slices.Contains(got.TempFiles, codexHome) {
		t.Fatalf("CODEX_HOME = %q, TempFiles = %v", codexHome, got.TempFiles)
	}

	config, err := os.ReadFile(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(config)
	if !strings.HasPrefix(text, existingCodexConfig) {
		t.Fatalf("user config not preserved byte for byte:\n%s", text)
	}
	section := text[len(existingCodexConfig):]
	for _, want := range []string{
		"[mcp_servers.palinurus]", `command = "/opt/palinurus/helper"`, `args = ["mcp"]`, "tool_timeout_sec = 900",
		`PALINURUS_TOKEN = "tok\"en\\secret"`, `PALINURUS_PORT = "18749"`, `PALINURUS_WORKSPACE_ID = "ws-1"`,
		`PALINURUS_SESSION_ID = "sess-1"`, `PALINURUS_CTL = "/tmp/palinurus-x/ctl"`,
		`PALINURUS_CTL_SECRET = "ctl-secret-value-0123456789"`, `PALINURUS_TASK = "task-42"`,
	} {
		if !strings.Contains(section, want) {
			t.Fatalf("generated section lacks %q:\n%s", want, section)
		}
	}
	if info, _ := os.Stat(filepath.Join(codexHome, "config.toml")); info.Mode().Perm() != 0600 {
		t.Fatalf("config mode = %v", info.Mode().Perm())
	}
	if info, _ := os.Stat(codexHome); info.Mode().Perm() != 0700 {
		t.Fatalf("home mode = %v", info.Mode().Perm())
	}

	// Everything else in the real home stays reachable through links.
	for _, name := range []string{"auth.json", "sessions"} {
		target, err := os.Readlink(filepath.Join(codexHome, name))
		if err != nil || target != filepath.Join(realHome, name) {
			t.Fatalf("%s link = %q, %v", name, target, err)
		}
	}
	if after, _ := os.ReadFile(filepath.Join(realHome, "config.toml")); string(after) != existingCodexConfig {
		t.Fatalf("real config changed: %q", after)
	}
}

func TestCodexWorksWithoutExistingHomeOrConfig(t *testing.T) {
	c, _ := newCodexFixture(t)
	c.CodexHome = filepath.Join(t.TempDir(), "missing")
	got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(got.TempFiles)
	if _, err := os.Stat(filepath.Join(got.TempFiles[0], "config.toml")); err != nil {
		t.Fatal(err)
	}
}

func TestCodexRequiresTokenAndPort(t *testing.T) {
	c, _ := newCodexFixture(t)
	if _, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: map[string]string{"PALINURUS_PORT": "1"}}); err == nil {
		t.Fatal("missing token accepted")
	}
	if _, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: map[string]string{"PALINURUS_TOKEN": "t", "PALINURUS_PORT": "0"}}); err == nil {
		t.Fatal("bad port accepted")
	}
}

func TestCodexResumeArgs(t *testing.T) {
	c, _ := newCodexFixture(t)
	for _, tc := range []struct {
		id   string
		want []string
	}{{"", []string{"resume", "--last"}}, {"abc-123", []string{"resume", "abc-123"}}} {
		got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), Continue: tc.id == "", ResumeSessionID: tc.id})
		if err != nil {
			t.Fatal(err)
		}
		removeAll(got.TempFiles)
		if !slices.Equal(got.Args, tc.want) {
			t.Fatalf("args = %v; want %v", got.Args, tc.want)
		}
	}
	if _, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv(), ResumeSessionID: "--yolo"}); err == nil {
		t.Fatal("option-like session id accepted")
	}
}

func TestCodexNeverUsesApprovalBypassFlags(t *testing.T) {
	c, _ := newCodexFixture(t)
	got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(got.TempFiles)
	if len(got.Args) != 0 {
		t.Fatalf("args = %v; want none", got.Args)
	}
}

func TestCodexDetectKeepsInstalledWhenVersionCheckTimesOut(t *testing.T) {
	previous := detectTimeout
	detectTimeout = 200 * time.Millisecond
	t.Cleanup(func() { detectTimeout = previous })

	bin := t.TempDir()
	writeFakeCLI(t, bin, "codex", `exec sleep 5`)
	t.Setenv("PATH", bin)

	det, err := Codex{Home: t.TempDir(), SearchDirs: []string{t.TempDir()}}.Detect()
	if err != nil {
		t.Fatal(err)
	}
	if !det.Installed || det.Path == "" || det.Version != "" {
		t.Fatalf("detect with slow --version = %+v; want Installed with empty version", det)
	}
}

// Codex 0.177+ keeps its shared app-server daemon's sockets and locks under
// CODEX_HOME and refuses to start when that folder is a link. A link would also
// hand the session to the user's own daemon, which has no palinurus server.
func TestCodexHomeKeepsDaemonStateOutOfTheLinkedEntries(t *testing.T) {
	c, realHome := newCodexFixture(t)
	for _, dir := range []string{"app-server-daemon", "app-server-control"} {
		if err := os.MkdirAll(filepath.Join(realHome, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	got, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(got.TempFiles)
	codexHome := got.TempFiles[0]
	for _, dir := range []string{"app-server-daemon", "app-server-control"} {
		if _, err := os.Lstat(filepath.Join(codexHome, dir)); !os.IsNotExist(err) {
			t.Fatalf("%s must be left for Codex to create in the session home, Lstat err = %v", dir, err)
		}
	}
	if _, err := os.Readlink(filepath.Join(codexHome, "auth.json")); err != nil {
		t.Fatalf("login still linked: %v", err)
	}
}

// A Codex that offers --no-daemon runs without the shared app-server daemon, so
// nothing outlives the session or its temporary CODEX_HOME. Older builds lack
// the flag and must not get it.
func TestCodexRunsWithoutTheSharedDaemonWhenOffered(t *testing.T) {
	c, _ := newCodexFixture(t)
	c.BinaryPath = writeFakeCLI(t, t.TempDir(), "codex",
		`if [ "$1" = "--help" ]; then echo "      --no-daemon"; echo "          Run without the shared background server"; else echo "codex-cli 0.177.1"; fi`)
	for _, tc := range []struct {
		params LaunchParams
		want   []string
	}{
		{LaunchParams{MCPEnv: codexMCPEnv()}, []string{"--no-daemon"}},
		{LaunchParams{MCPEnv: codexMCPEnv(), Continue: true}, []string{"resume", "--last", "--no-daemon"}},
		{LaunchParams{MCPEnv: codexMCPEnv(), ResumeSessionID: "abc-123"}, []string{"resume", "abc-123", "--no-daemon"}},
	} {
		got, err := c.BuildLaunchSpec(tc.params)
		if err != nil {
			t.Fatal(err)
		}
		removeAll(got.TempFiles)
		if !slices.Equal(got.Args, tc.want) {
			t.Fatalf("args = %v; want %v", got.Args, tc.want)
		}
	}
}
