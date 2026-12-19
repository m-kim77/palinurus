package mcpserver

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

const testSecret = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

func writeSecret(t *testing.T, dir, secret string, mode os.FileMode) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, sandbox.SessionSecretFile)
	if err := os.WriteFile(file, []byte(secret), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(file, mode); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestFindSessionSecretReadsTheProtectedSessionFolder(t *testing.T) {
	_, root, temp := protectedSession(t)
	writeSecret(t, filepath.Join(root, "m"), testSecret+"\n", 0o600)
	if got := findSessionSecret("", temp, 5000, parentChain); got != testSecret {
		t.Fatalf("secret = %q", got)
	}
}

func TestFindSessionSecretReadsTheSessionDirOfAnUnprotectedSession(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "pal-s-4200-abcdef")
	writeSecret(t, filepath.Join(root, "m"), testSecret, 0o600)
	if got := findSessionSecret(root, os.TempDir(), 5000, parentChain); got != testSecret {
		t.Fatalf("secret = %q", got)
	}
}

func TestFindSessionSecretRefusesWhatIsNotThisSessionsPrivateFile(t *testing.T) {
	_, root, temp := protectedSession(t)
	file := writeSecret(t, filepath.Join(root, "m"), testSecret, 0o600)
	// Another helper's folder (its pid is not our ancestor).
	if got := findSessionSecret("", temp, 6000, func(int) (int, error) { return 1, nil }); got != "" {
		t.Fatalf("non-ancestor helper: %q", got)
	}
	// A file others can read.
	if err := os.Chmod(file, 0o644); err != nil {
		t.Fatal(err)
	}
	if got := findSessionSecret("", temp, 5000, parentChain); got != "" {
		t.Fatalf("readable file accepted: %q", got)
	}
	// A symlink to the file.
	link := filepath.Join(root, "m", "link")
	_ = os.Chmod(file, 0o600)
	_ = os.Remove(file)
	writeSecret(t, filepath.Join(root, "other"), testSecret, 0o600)
	if err := os.Symlink(filepath.Join(root, "other", sandbox.SessionSecretFile), link); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(link, file); err != nil {
		t.Fatal(err)
	}
	if got := findSessionSecret("", temp, 5000, parentChain); got != "" {
		t.Fatalf("symlinked file accepted: %q", got)
	}
}

// With no folder of its own the session has no secret: the helper root is never searched.
func TestFindSessionSecretNeverFallsBackToTheHelperRoot(t *testing.T) {
	parent := t.TempDir()
	writeSecret(t, filepath.Join(parent, "palinurus-helper-4200-abc"), testSecret, 0o600)
	writeSecret(t, filepath.Join(parent, "m"), testSecret, 0o600)
	if got := findSessionSecret("", parent, 5000, parentChain); got != "" {
		t.Fatalf("secret = %q", got)
	}
	// A session dir that is not a pal-s-<pid>-* folder is refused.
	if got := findSessionSecret(parent, parent, 5000, parentChain); got != "" {
		t.Fatalf("secret from a misnamed folder = %q", got)
	}
}
