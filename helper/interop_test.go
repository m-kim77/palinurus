package main

import (
	"context"
	"os"
	"os/exec"
	"testing"
	"time"
)

// Re-enter the test executable so -race instruments the Go bridge subprocesses too.
func TestMCPProcess(t *testing.T) {
	if os.Getenv("PALINURUS_TEST_MCP") != "1" {
		t.Skip("only invoked by interop.mjs")
	}
	os.Args = []string{os.Args[0], "mcp"}
	main()
	os.Exit(0)
}

func TestBridgeInterop(t *testing.T) {
	if testing.Short() {
		t.Skip("requires Node and npm ci")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("install Node >=22.18 for bridge interoperability")
	}
	if _, err := os.Stat("../node_modules/ws"); err != nil {
		t.Skip("run npm ci for bridge interoperability")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--test", "--test-reporter=spec", "scripts/interop.mjs")
	cmd.Env = append(cmd.Environ(), "PALINURUS_TEST_BINARY="+exe)
	output, err := cmd.CombinedOutput()
	t.Logf("\n%s", output)
	if err != nil {
		t.Fatal(err)
	}
}
