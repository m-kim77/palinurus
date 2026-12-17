package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// A session that dumps its whole environment and its arguments: the proof
// secret must be in neither.
const dumpScript = "stty -echo; printf 'dir:%s:end\\n' \"$PALINURUS_SESSION_DIR\"; env; printf 'args:%s:done\\n' \"$*\"; while IFS= read -r line; do :; done"

var secretPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

func secretClient(t *testing.T, parent string) (*sessionReader, string) {
	t.Helper()
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	registered, err := registry.Add(dir, "developer", "Secret")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: registry, tempParent: parent, presets: []agentPreset{
		{id: "dump", adapter: testPreset{script: dumpScript}},
	}})
	return newSessionReader(c), registered.ID
}

func TestStartedCarriesTheSecretAndOnlyTheSessionFolderHoldsIt(t *testing.T) {
	r, workspaceID := secretClient(t, t.TempDir())
	msg := startMessage(workspaceID)
	msg["agent"] = "dump"
	r.send(msg)
	started := r.expect("started")
	if !secretPattern.MatchString(started.SessionSecret) {
		t.Fatalf("started secret has the wrong shape (%d chars)", len(started.SessionSecret))
	}
	dir := sessionDirOf(r, started.SessionID)
	file := filepath.Join(dir, sandbox.SessionMCPName, sandbox.SessionSecretFile)
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("secret file mode = %v", info.Mode().Perm())
	}
	raw, err := os.ReadFile(file)
	if err != nil || string(raw) != started.SessionSecret {
		t.Fatalf("the file does not hold the secret sent to the panel (%v)", err)
	}
	r.waitOutput(started.SessionID, ":done")
	if out := r.text(started.SessionID); strings.Contains(out, started.SessionSecret) {
		t.Fatal("the secret is in the CLI's environment or arguments")
	}
	// The folder is the only place on disk under the temp parent that holds it.
	_ = filepath.WalkDir(filepath.Dir(dir), func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || path == file {
			return nil
		}
		if data, _ := os.ReadFile(path); strings.Contains(string(data), started.SessionSecret) {
			t.Errorf("secret also in %s", path)
		}
		return nil
	})
}

func TestEachSessionHasItsOwnSecretAndFolder(t *testing.T) {
	r, workspaceID := secretClient(t, t.TempDir())
	var secrets, dirs []string
	for range 2 {
		msg := startMessage(workspaceID)
		msg["agent"] = "dump"
		r.send(msg)
		started := r.expect("started")
		secrets = append(secrets, started.SessionSecret)
		dirs = append(dirs, sessionDirOf(r, started.SessionID))
	}
	if secrets[0] == secrets[1] || dirs[0] == dirs[1] {
		t.Fatal("two sessions share a secret or a folder")
	}
	for i, dir := range dirs {
		raw, err := os.ReadFile(filepath.Join(dir, sandbox.SessionMCPName, sandbox.SessionSecretFile))
		if err != nil || string(raw) != secrets[i] {
			t.Fatalf("session %d: its folder does not hold its own secret (%v)", i, err)
		}
	}
}

func TestSessionWithoutAPrivateFolderGetsNoSecretFile(t *testing.T) {
	// A temp parent inside the shared /tmp cannot hold a private folder.
	r, workspaceID := secretClient(t, "/tmp")
	msg := startMessage(workspaceID)
	msg["agent"] = "dump"
	r.send(msg)
	started := r.expect("started")
	if got := sessionDirOf(r, started.SessionID); got != "" {
		t.Fatalf("session dir %q without a private temp parent", got)
	}
}
