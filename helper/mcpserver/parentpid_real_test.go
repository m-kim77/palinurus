package mcpserver

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

// TestParentProbeChild runs inside the sandbox for
// TestLookupParentPIDInsideSeatbelt: it prints its grandparent, found
// through its same-sandbox parent.
func TestParentProbeChild(t *testing.T) {
	if os.Getenv("PAL_PARENT_PROBE") == "" {
		t.Skip("only runs as the sandboxed child")
	}
	grand, err := lookupParentPID(os.Getppid())
	fmt.Printf("grandparent=%d err=%v\n", grand, err)
}

// The Palinurus MCP server runs inside a wrapped CLI's profile and walks
// its ancestors: the CLI (same sandbox) up to the helper (outside). /bin/ps
// is setuid and cannot run there; the sysctl lookup must still work.
func TestLookupParentPIDInsideSeatbelt(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("Seatbelt is macOS only")
	}
	if _, err := os.Stat("/usr/bin/sandbox-exec"); err != nil {
		t.Skip("sandbox-exec is missing")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	dirs := sandbox.SessionDirs{Root: root, Temp: filepath.Join(root, "t"), Config: filepath.Join(root, "c"), MCP: filepath.Join(root, "m")}
	for _, dir := range []string{dirs.Temp, dirs.Config, dirs.MCP} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	plan := sandbox.Build(nil, true, dirs, sandbox.Denies{Full: []string{dirs.Config}})
	profile, err := sandbox.SeatbeltProfile(plan, sandbox.SeatbeltSpec{Reads: []string{exe}})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dirs.Config, "p.sb")
	if err := os.WriteFile(path, []byte(profile), 0o600); err != nil {
		t.Fatal(err)
	}
	// "; true" keeps sh as the child's same-sandbox parent, like the CLI.
	cmd := exec.Command("/usr/bin/sandbox-exec", "-f", path, "/bin/sh", "-c", `"$0" -test.run='^TestParentProbeChild$' -test.v; true`, exe)
	cmd.Env = append(os.Environ(), "PAL_PARENT_PROBE=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child: %v\n%s", err, out)
	}
	want := fmt.Sprintf("grandparent=%d err=<nil>", os.Getpid())
	if !strings.Contains(string(out), want) {
		t.Fatalf("child output %q; want %q", out, want)
	}
}
