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
	if got := findSessionEnv("", temp+"/", 5000, parentChain); got["PALINURUS_TOKEN"] != "session" {
		t.Fatalf("env = %v", got)
	}
	// Another helper's session folder is not ours.
	if got := findSessionEnv("", temp, 6000, func(int) (int, error) { return 1, nil }); got != nil {
		t.Fatalf("non-ancestor helper: %v", got)
	}
	// A folder others can read is refused, as in the old lookup.
	if err := os.Chmod(filepath.Join(root, "m"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := findSessionEnv("", temp, 5000, parentChain); got != nil {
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
	if got := findSessionEnv("", temp, 5000, parentChain); got != nil {
		t.Fatalf("env = %v; want nothing without the MCP folder", got)
	}
}

func TestFindSessionEnvWithoutProtectionKeepsOldLookup(t *testing.T) {
	parent := t.TempDir()
	writeSessionEnv(t, filepath.Join(parent, "palinurus-helper-4200-abc"), "old")
	if got := findSessionEnv("", parent, 5000, parentChain); got["PALINURUS_TOKEN"] != "old" {
		t.Fatalf("env = %v", got)
	}
	// A folder merely named t is not a session folder.
	plain := filepath.Join(parent, "t")
	writeSessionEnv(t, filepath.Join(plain, "palinurus-helper-4200-x"), "plain")
	if got := findSessionEnv("", plain, 5000, parentChain); got["PALINURUS_TOKEN"] != "plain" {
		t.Fatalf("plain t env = %v", got)
	}
}

// envSession makes the private folder of an unprotected session: only m.
func envSession(t *testing.T, parent, name, token string) string {
	t.Helper()
	root := filepath.Join(parent, name)
	writeSessionEnv(t, filepath.Join(root, "m"), token)
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestFindSessionEnvReadsTheSessionFolderNamedInTheVariable(t *testing.T) {
	parent := t.TempDir()
	first := envSession(t, parent, "pal-s-4200-aaaaaa", "first")
	second := envSession(t, parent, "pal-s-4200-bbbbbb", "second")
	// The helper root's old shared file is a third, unrelated token.
	writeSessionEnv(t, filepath.Join(parent, "palinurus-helper-4200-abc"), "shared")
	for _, tc := range []struct{ dir, want string }{{first, "first"}, {second, "second"}} {
		// The CLI's TMPDIR is whatever it likes, here the helper's parent.
		if got := findSessionEnv(tc.dir, parent, 5000, parentChain); got["PALINURUS_TOKEN"] != tc.want {
			t.Fatalf("%s: env = %v; want %s", tc.dir, got, tc.want)
		}
	}
}

func TestFindSessionEnvNeverFallsBackFromANamedSessionFolder(t *testing.T) {
	parent := t.TempDir()
	writeSessionEnv(t, filepath.Join(parent, "palinurus-helper-4200-abc"), "shared")
	good := envSession(t, parent, "pal-s-4200-aaaaaa", "good")
	other := envSession(t, parent, "pal-s-6000-cccccc", "other-helper")
	loose := envSession(t, parent, "pal-s-4200-dddddd", "loose")
	if err := os.Chmod(loose, 0o755); err != nil {
		t.Fatal(err)
	}
	gone := filepath.Join(parent, "pal-s-4200-eeeeee")
	for name, dir := range map[string]string{
		"helper is not an ancestor": other,
		"folder others can read":    loose,
		"missing folder":            gone,
		"not a session folder name": filepath.Join(parent, "palinurus-helper-4200-abc"),
		"relative path":             "pal-s-4200-aaaaaa",
		"traversal":                 good + "/../pal-s-4200-dddddd",
	} {
		if got := findSessionEnv(dir, parent, 5000, parentChain); got != nil {
			t.Errorf("%s: env = %v; want nothing", name, got)
		}
	}
	if got := findSessionEnv(good, parent, 5000, parentChain); got["PALINURUS_TOKEN"] != "good" {
		t.Fatalf("good folder: %v", got)
	}
}

func TestFindSessionEnvRefusesAFileOthersCanRead(t *testing.T) {
	parent := t.TempDir()
	root := envSession(t, parent, "pal-s-4200-aaaaaa", "open")
	if err := os.Chmod(filepath.Join(root, "m", sessionEnvFileName), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := findSessionEnv(root, parent, 5000, parentChain); got != nil {
		t.Fatalf("world-readable file accepted: %v", got)
	}
}

// A protected session keeps its own lookup even if the variable is set.
func TestFindSessionEnvProtectedTMPDIRWinsOverTheVariable(t *testing.T) {
	parent, root, temp := protectedSession(t)
	writeSessionEnv(t, filepath.Join(root, "m"), "protected")
	other := envSession(t, parent, "pal-s-4200-zzzzzz", "other")
	if got := findSessionEnv(other, temp, 5000, parentChain); got["PALINURUS_TOKEN"] != "protected" {
		t.Fatalf("env = %v", got)
	}
}
