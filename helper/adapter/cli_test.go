package adapter

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/session"
)

func TestDetectRunsVersionCheckOncePerBinary(t *testing.T) {
	counter := filepath.Join(t.TempDir(), "runs")
	bin := writeFakeCLI(t, t.TempDir(), "claude", `echo run >> '`+counter+`'; echo "2.1.0 (Claude Code)"`)
	c := Claude{BinaryPath: bin}
	for range 3 {
		det, err := c.Detect()
		if err != nil || !det.Installed || det.Version != "2.1.0" {
			t.Fatalf("detect = %+v, %v", det, err)
		}
	}
	data, _ := os.ReadFile(counter)
	if runs := strings.Count(string(data), "run"); runs != 1 {
		t.Fatalf("--version ran %d times; want 1", runs)
	}
}

func TestDetectCacheNoticesAReplacedBinary(t *testing.T) {
	dir := t.TempDir()
	bin := writeFakeCLI(t, dir, "claude", `echo "1.0.0"`)
	c := Claude{BinaryPath: bin}
	if det, _ := c.Detect(); det.Version != "1.0.0" {
		t.Fatalf("version = %q", det.Version)
	}
	writeFakeCLI(t, dir, "claude", `echo "2.0.0 and a longer body"`)
	if det, _ := c.Detect(); det.Version != "2.0.0" {
		t.Fatalf("version after replacement = %q", det.Version)
	}
}

func userErrorCode(t *testing.T, err error) string {
	t.Helper()
	userErr, ok := session.AsUserError(err)
	if !ok {
		t.Fatalf("err = %v; want a user error", err)
	}
	if strings.Contains(userErr.Message, "/") || strings.Contains(strings.ToLower(userErr.Message), "token=") {
		t.Fatalf("unsafe message %q", userErr.Message)
	}
	return userErr.Code
}

func TestStartErrorsForMissingCLIAndMCPEnvAreUserErrors(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	empty := t.TempDir()
	for name, build := range map[string]func(map[string]string) error{
		"claude": func(env map[string]string) error {
			_, err := Claude{Home: empty, SearchDirs: []string{empty}, HelperPath: "/opt/h"}.BuildLaunchSpec(LaunchParams{MCPEnv: env})
			return err
		},
		"codex": func(env map[string]string) error {
			_, err := Codex{Home: empty, SearchDirs: []string{empty}, HelperPath: "/opt/h", CodexHome: empty}.BuildLaunchSpec(LaunchParams{MCPEnv: env})
			return err
		},
	} {
		if got := userErrorCode(t, build(codexMCPEnv())); got != "cli_not_installed" {
			t.Fatalf("%s missing CLI code = %q", name, got)
		}
	}
	bin := writeFakeCLI(t, t.TempDir(), "claude", `echo 2.1.0`)
	for _, env := range []map[string]string{nil, {"PALINURUS_TOKEN": "t"}, {"PALINURUS_TOKEN": "t", "PALINURUS_PORT": "70000"}, {"PALINURUS_TOKEN": "t", "PALINURUS_PORT": "1023"}, {"PALINURUS_PORT": "1234"}} {
		_, err := Claude{BinaryPath: bin, HelperPath: "/opt/h", TempDir: t.TempDir()}.BuildLaunchSpec(LaunchParams{MCPEnv: env})
		if got := userErrorCode(t, err); got != "mcp_unavailable" {
			t.Fatalf("env %v code = %q", env, got)
		}
	}
}
