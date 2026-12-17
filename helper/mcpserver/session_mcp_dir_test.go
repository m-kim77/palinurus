package mcpserver

import (
	"os"
	"path/filepath"
	"testing"
)

func writeSessionEnv(t *testing.T, dir, token string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw := []byte(`{"PALINURUS_TOKEN":"` + token + `"}`)
	if err := os.WriteFile(filepath.Join(dir, sessionEnvFileName), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

// parentChain makes 5000 (MCP server's parent, the CLI) a child of 4200 (helper).
func parentChain(pid int) (int, error) {
	if pid == 5000 {
		return 4200, nil
	}
	return 1, nil
}

func protectedSession(t *testing.T) (parent, root, temp string) {
	t.Helper()
	parent = t.TempDir()
	root = filepath.Join(parent, "pal-s-4200-abcdef")
	temp = filepath.Join(root, "t")
	if err := os.MkdirAll(temp, 0o700); err != nil {
		t.Fatal(err)
	}
	return parent, root, temp
}

func TestFindSessionEnvReadsProtectedSessionMCPFolder(t *testing.T) {
	_, root, temp := protectedSession(t)
	writeSessionEnv(t, filepath.Join(root, "m"), "session")
	if got := findSessionEnv(temp+"/", 5000, parentChain); got["PALINURUS_TOKEN"] != "session" {
		t.Fatalf("env = %v", got)
	}
	// Another helper's session folder is not ours.
	if got := findSessionEnv(temp, 6000, func(int) (int, error) { return 1, nil }); got != nil {
		t.Fatalf("non-ancestor helper: %v", got)
	}
	// A folder others can read is refused, as in the old lookup.
	if err := os.Chmod(filepath.Join(root, "m"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := findSessionEnv(temp, 5000, parentChain); got != nil {
		t.Fatalf("shared MCP folder accepted: %v", got)
	}
}

// The CLI can write its own TMPDIR and the parent's other folders may hold
// other helpers' tokens; neither is searched for a protected session.
func TestFindSessionEnvIgnoresFilesPlantedInTMPDIR(t *testing.T) {
	parent, _, temp := protectedSession(t)
	writeSessionEnv(t, temp, "planted")
	writeSessionEnv(t, filepath.Join(temp, "palinurus-helper-4200-fake"), "planted")
	writeSessionEnv(t, filepath.Join(parent, "palinurus-helper-4200-real"), "helper-root")
	if got := findSessionEnv(temp, 5000, parentChain); got != nil {
		t.Fatalf("env = %v; want nothing without the MCP folder", got)
	}
}

func TestFindSessionEnvWithoutProtectionKeepsOldLookup(t *testing.T) {
	parent := t.TempDir()
	writeSessionEnv(t, filepath.Join(parent, "palinurus-helper-4200-abc"), "old")
	if got := findSessionEnv(parent, 5000, parentChain); got["PALINURUS_TOKEN"] != "old" {
		t.Fatalf("env = %v", got)
	}
	// A folder merely named t is not a session folder.
	plain := filepath.Join(parent, "t")
	writeSessionEnv(t, filepath.Join(plain, "palinurus-helper-4200-x"), "plain")
	if got := findSessionEnv(plain, 5000, parentChain); got["PALINURUS_TOKEN"] != "plain" {
		t.Fatalf("plain t env = %v", got)
	}
}
