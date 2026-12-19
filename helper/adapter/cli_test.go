package adapter

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/m-kim77/palinurus/helper/sandbox"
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

func TestMain(m *testing.M) {
	// Test the shell runner with explicit fixtures. Adapter tests must not run
	// a developer's startup scripts or discover programs on their shell PATH.
	shellEnvironment = func() map[string]string { return nil }
	if log := os.Getenv(fakeMCPLogEnv); log != "" {
		// The test binary doubles as a stdio MCP server for real CLI tests.
		os.Exit(runFakeMCP(log))
	}
	os.Exit(m.Run())
}

func TestReadShellEnvironment(t *testing.T) {
	home := t.TempDir()
	shell := writeFakeCLI(t, t.TempDir(), "login-shell", `
[ "$1" = "-ilc" ] || exit 1
printf 'startup banner\n'
export PALINURUS_TEST_ENV_VALUE='multiple=equals
second line'
export PALINURUS_TEST_SHELL_DIR="$PWD"
exec /bin/sh -c "$2"`)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	got, err := readShellEnvironment(ctx, shell, home)
	if err != nil {
		t.Fatal(err)
	}
	if got["PALINURUS_TEST_ENV_VALUE"] != "multiple=equals\nsecond line" {
		t.Fatalf("shell value = %q", got["PALINURUS_TEST_ENV_VALUE"])
	}
	entry, err := os.Stat(got["PALINURUS_TEST_SHELL_DIR"])
	want, homeErr := os.Stat(home)
	if err != nil || homeErr != nil || !os.SameFile(entry, want) {
		t.Fatalf("shell ran from %q, want %q", got["PALINURUS_TEST_SHELL_DIR"], home)
	}
}

func TestReadShellEnvironmentTimesOut(t *testing.T) {
	shell := writeFakeCLI(t, t.TempDir(), "slow-shell", "exec /bin/sleep 10")
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	got, err := readShellEnvironment(ctx, shell, t.TempDir())
	if got != nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shell read = %v, %v; want deadline exceeded", got, err)
	}
}

func TestCLIEnvironmentPathAndProvider(t *testing.T) {
	bin, shellBin, inheritedBin, fallback := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	cli := filepath.Join(bin, "codex")
	if err := os.WriteFile(cli, []byte("#!/usr/bin/env node\n"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", inheritedBin)
	t.Setenv("HTTP_PROXY", "inherited-proxy")
	for _, key := range []string{"OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "AWS_PROFILE", "CLAUDE_CODE_USE_BEDROCK"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	shell := map[string]string{
		"PATH":                    strings.Join([]string{".", shellBin, bin, ""}, string(os.PathListSeparator)),
		"HTTP_PROXY":              "ignored-proxy",
		"OPENAI_BASE_URL":         "openai-gateway",
		"ANTHROPIC_BASE_URL":      "anthropic-gateway",
		"CLAUDE_CODE_USE_BEDROCK": "1",
		"AWS_PROFILE":             "bedrock-profile",
		"CODEX_HOME":              "must-not-override-session-home",
	}
	if _, _, err := cliEnvironment(cli, []string{fallback}, CodexName, shell); userErrorCode(t, err) != "cli_node_not_found" {
		t.Fatalf("missing Node error = %v", err)
	}
	writeFakeCLI(t, fallback, "node", "exit 0")
	wantPath := strings.Join([]string{bin, shellBin, inheritedBin, fallback}, string(os.PathListSeparator))
	for _, test := range []struct {
		provider       string
		want, excluded []string
	}{
		{CodexName, []string{"OPENAI_BASE_URL=openai-gateway"}, []string{"ANTHROPIC_BASE_URL=anthropic-gateway", "AWS_PROFILE=bedrock-profile"}},
		{ClaudeName, []string{"ANTHROPIC_BASE_URL=anthropic-gateway", "CLAUDE_CODE_USE_BEDROCK=1", "AWS_PROFILE=bedrock-profile"}, []string{"OPENAI_BASE_URL=openai-gateway"}},
	} {
		t.Run(test.provider, func(t *testing.T) {
			env, path, err := cliEnvironment(cli, []string{fallback}, test.provider, shell)
			if err != nil || path != wantPath || !slices.Contains(env, "PATH="+wantPath) {
				t.Fatalf("PATH = %q, env = %v, error = %v; want %q", path, env, err, wantPath)
			}
			for _, entry := range test.want {
				if !slices.Contains(env, entry) {
					t.Errorf("missing environment entry %q", entry)
				}
			}
			for _, entry := range append(test.excluded, "HTTP_PROXY=ignored-proxy", "CODEX_HOME=must-not-override-session-home") {
				if slices.Contains(env, entry) {
					t.Errorf("unexpected environment entry %q", entry)
				}
			}
		})
	}
}

func TestUsesEnvNode(t *testing.T) {
	for _, tc := range []struct {
		line string
		want bool
	}{
		{"#!/usr/bin/env node", true},
		{"#! /usr/bin/env -S node --no-warnings", true},
		{"#!/usr/bin/env nodejs", false},
		{"#!/usr/bin/node", false},
		{"#!/bin/sh\n# /usr/bin/env node", false},
		{"echo '#!/usr/bin/env node'", false},
	} {
		t.Run(tc.line, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "cli")
			if err := os.WriteFile(path, []byte(tc.line), 0755); err != nil {
				t.Fatal(err)
			}
			if got := usesEnvNode(path); got != tc.want {
				t.Errorf("usesEnvNode = %t; want %t", got, tc.want)
			}
		})
	}
}

func TestRealCodexHomeUsesShellFallback(t *testing.T) {
	saved := shellEnvironment
	t.Cleanup(func() { shellEnvironment = saved })
	shellHome := t.TempDir()
	shellEnvironment = func() map[string]string { return map[string]string{"CODEX_HOME": shellHome} }
	t.Setenv("CODEX_HOME", "")
	if err := os.Unsetenv("CODEX_HOME"); err != nil {
		t.Fatal(err)
	}
	c := Codex{Home: t.TempDir()}
	if got, err := c.realCodexHome(); err != nil || got != shellHome {
		t.Fatalf("shell home = %q, %v; want %q", got, err, shellHome)
	}
	inheritedHome := t.TempDir()
	t.Setenv("CODEX_HOME", inheritedHome)
	if got, err := c.realCodexHome(); err != nil || got != inheritedHome {
		t.Fatalf("inherited home = %q, %v; want %q", got, err, inheritedHome)
	}
}

func TestClaudeProtectedPathsIncludeAMovedConfigFolder(t *testing.T) {
	// Arrange
	saved := shellEnvironment
	t.Cleanup(func() { shellEnvironment = saved })
	home := t.TempDir()
	fromShell := filepath.Join(t.TempDir(), "claude-shell")
	fromEnv := filepath.Join(t.TempDir(), "claude-env")
	shellEnvironment = func() map[string]string { return map[string]string{"CLAUDE_CONFIG_DIR": fromShell} }
	t.Setenv("CLAUDE_CONFIG_DIR", fromEnv)
	claude := Claude{Home: home, SearchDirs: []string{filepath.Join(home, "bin")}}

	// Act
	paths := claude.ProtectedPaths()

	// Assert
	for _, want := range []string{fromShell, fromEnv} {
		at := slices.IndexFunc(paths, func(p sandbox.OwnedPath) bool { return p.Path == want })
		if at < 0 || paths[at].Owner != sandbox.OwnerClaude {
			t.Errorf("%s is not a Claude-owned protected path: %+v", want, paths)
		}
	}
}

func TestClaudeProtectedPathsLeaveTheDefaultConfigFolderToThePlan(t *testing.T) {
	// Arrange
	saved := shellEnvironment
	t.Cleanup(func() { shellEnvironment = saved })
	home := t.TempDir()
	shellEnvironment = func() map[string]string {
		return map[string]string{"CLAUDE_CONFIG_DIR": filepath.Join(home, ".claude")}
	}
	t.Setenv("CLAUDE_CONFIG_DIR", "relative/dir")
	claude := Claude{Home: home, SearchDirs: []string{filepath.Join(home, "bin")}}

	// Act
	paths := claude.ProtectedPaths()

	// Assert
	if slices.ContainsFunc(paths, func(p sandbox.OwnedPath) bool { return p.Owner == sandbox.OwnerClaude }) {
		t.Fatalf("a default or relative folder was added: %+v", paths)
	}
}
