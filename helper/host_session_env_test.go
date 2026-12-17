package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/adapter"
	"github.com/m-kim77/palinurus/helper/sandbox"
	"github.com/m-kim77/palinurus/helper/session"
	"github.com/m-kim77/palinurus/helper/workspace"
)

// envFilePreset stands in for a Generic CLI: it writes a session-env.json
// holding a token made from its session id, in its TempDir.
type envFilePreset struct {
	testPreset
	dir  string
	fail bool
}

const envFileScript = "stty -echo; printf 'dir:%s:end\\n' \"$PALINURUS_SESSION_DIR\"; while IFS= read -r line; do :; done"

func (a envFilePreset) WithSessionEnvDir(dir string) session.Adapter {
	a.dir = dir
	return a
}

func (a envFilePreset) Start(s *session.Session) (session.LaunchSpec, error) {
	if a.fail {
		return session.LaunchSpec{}, os.ErrInvalid
	}
	if err := os.MkdirAll(a.dir, 0o700); err != nil {
		return session.LaunchSpec{}, err
	}
	file := filepath.Join(a.dir, "session-env.json")
	if err := os.WriteFile(file, []byte(`{"PALINURUS_TOKEN":"tok-`+s.ID+`"}`), 0o600); err != nil {
		return session.LaunchSpec{}, err
	}
	return session.LaunchSpec{Path: "/bin/sh", Args: []string{"-c", envFileScript}, TempFiles: []string{file}}, nil
}

func envFileClient(t *testing.T, tempParent, sharedDir string) (*sessionReader, string) {
	t.Helper()
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	registered, err := registry.Add(dir, "developer", "Env")
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, hostConfig{workspaces: registry, tempParent: tempParent, presets: []agentPreset{
		{id: "agy", adapter: envFilePreset{testPreset: testPreset{script: envFileScript}, dir: sharedDir}},
		{id: "fixture", adapter: testPreset{script: multiScript}},
		{id: "broken", adapter: envFilePreset{fail: true}},
	}})
	return newSessionReader(c), registered.ID
}

func startAgent(r *sessionReader, workspaceID, agent string) string {
	r.Helper()
	msg := startMessage(workspaceID)
	msg["agent"] = agent
	r.send(msg)
	return r.expect("started").SessionID
}

// sessionDirOf reads the folder the CLI was told in PALINURUS_SESSION_DIR.
func sessionDirOf(r *sessionReader, id string) string {
	r.Helper()
	r.waitOutput(id, ":end")
	text := r.text(id)
	start := strings.Index(text, "dir:") + len("dir:")
	return text[start:strings.Index(text, ":end")]
}

func readToken(t *testing.T, dir string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, sandbox.SessionMCPName, "session-env.json"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestTwoUnprotectedSessionsEachGetTheirOwnEnvFolder(t *testing.T) {
	parent, shared := t.TempDir(), t.TempDir()
	r, workspaceID := envFileClient(t, parent, shared)
	first := startAgent(r, workspaceID, "agy")
	second := startAgent(r, workspaceID, "agy")
	firstDir, secondDir := sessionDirOf(r, first), sessionDirOf(r, second)

	if firstDir == secondDir {
		t.Fatalf("both sessions got %s", firstDir)
	}
	for id, dir := range map[string]string{first: firstDir, second: secondDir} {
		if filepath.Base(filepath.Dir(dir)) != filepath.Base(parent) {
			t.Fatalf("folder %s is not in the temp parent %s", dir, parent)
		}
		if pid, ok := sandbox.SessionDirPID(filepath.Base(dir)); !ok || pid != os.Getpid() {
			t.Fatalf("folder name %q is not pal-s-<helper pid>-*", dir)
		}
		info, err := os.Stat(dir)
		if err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("folder %s: %v %v", dir, info, err)
		}
		fileInfo, err := os.Stat(filepath.Join(dir, sandbox.SessionMCPName, "session-env.json"))
		if err != nil || fileInfo.Mode().Perm() != 0o600 {
			t.Fatalf("env file in %s: %v %v", dir, fileInfo, err)
		}
		// Each folder holds its own session's env, not the other's.
		if got := readToken(t, dir); !strings.Contains(got, "tok-"+id) {
			t.Fatalf("session %s folder holds %s", id, got)
		}
	}
	if readToken(t, firstDir) == readToken(t, secondDir) {
		t.Fatal("the two sessions' files are the same")
	}
	// Nothing went to the helper root's shared file.
	if _, err := os.Stat(filepath.Join(shared, "session-env.json")); !os.IsNotExist(err) {
		t.Fatalf("shared session-env.json written: %v", err)
	}

	r.send(map[string]any{"type": "stop", "session_id": first})
	r.waitExit(first)
	if _, err := os.Stat(firstDir); !os.IsNotExist(err) {
		t.Fatalf("ended session kept its folder: %v", err)
	}
	if got := readToken(t, secondDir); !strings.Contains(got, "tok-"+second) {
		t.Fatalf("the running session's file changed: %s", got)
	}
}

func TestUnprotectedStartIsNotBlockedByAnother(t *testing.T) {
	r, workspaceID := envFileClient(t, t.TempDir(), t.TempDir())
	ids := []string{startAgent(r, workspaceID, "agy"), startAgent(r, workspaceID, "agy"), startAgent(r, workspaceID, "fixture")}
	for _, id := range ids {
		r.send(map[string]any{"type": "stop", "session_id": id})
		r.waitExit(id)
	}
}

// A CLI that writes no session-env.json still gets a private folder, for the
// MCP server's proof secret, and nothing else is in it.
func TestSessionWithoutEnvFileGetsAFolderWithOnlyTheSecret(t *testing.T) {
	parent := t.TempDir()
	r, workspaceID := envFileClient(t, parent, t.TempDir())
	id := startAgent(r, workspaceID, "fixture")
	r.waitOutput(id, "ready\r\n")
	entries, _ := os.ReadDir(parent)
	if len(entries) != 1 {
		t.Fatalf("session folders: %v", entries)
	}
	mcp, err := os.ReadDir(filepath.Join(parent, entries[0].Name(), sandbox.SessionMCPName))
	if err != nil || len(mcp) != 1 || mcp[0].Name() != sandbox.SessionSecretFile {
		t.Fatalf("m folder: %v, %v", mcp, err)
	}
}

// A temp parent that cannot hold session folders (none, or the shared /tmp)
// keeps the old shared file, and so the old one-at-a-time rule.
func TestWithoutAPrivateTempParentOnlyOneSharedFileSessionRuns(t *testing.T) {
	for name, parent := range map[string]string{"no temp parent": "", "shared tmp": "/tmp"} {
		t.Run(name, func(t *testing.T) {
			shared := t.TempDir()
			r, workspaceID := envFileClient(t, parent, shared)
			first := startAgent(r, workspaceID, "agy")
			if got := sessionDirOf(r, first); got != "" {
				t.Fatalf("session dir variable %q without a private temp parent", got)
			}
			if _, err := os.Stat(filepath.Join(shared, "session-env.json")); err != nil {
				t.Fatal(err)
			}
			msg := startMessage(workspaceID)
			msg["agent"] = "agy"
			r.send(msg)
			refused := r.expect("error")
			if refused.Code != "unprotected_shared_env_busy" || !strings.Contains(refused.Message, "한 번에 하나만") {
				t.Fatalf("second start = %+v", refused)
			}
			// A CLI that writes no such file is not held back.
			other := startAgent(r, workspaceID, "fixture")
			r.send(map[string]any{"type": "stop", "session_id": first})
			r.waitExit(first)
			again := startAgent(r, workspaceID, "agy")
			for _, id := range []string{other, again} {
				r.send(map[string]any{"type": "stop", "session_id": id})
				r.waitExit(id)
			}
		})
	}
}

func TestAFailedSharedFileStartDoesNotHoldTheFile(t *testing.T) {
	shared := t.TempDir()
	r, workspaceID := envFileClient(t, "", shared)
	// Unwritable folder: the adapter's Start fails, so no session holds the file.
	r.send(map[string]any{"type": "start", "workspace_id": workspaceID, "agent": "broken", "cols": 80, "rows": 24})
	r.expect("error")
	id := startAgent(r, workspaceID, "agy")
	r.send(map[string]any{"type": "stop", "session_id": id})
	r.waitExit(id)
}

func TestFailedStartKeepsNoEnvFolder(t *testing.T) {
	parent := t.TempDir()
	home, dir := t.TempDir(), t.TempDir()
	registry := workspace.NewStore(workspace.DefaultPath(home), home)
	registered, err := registry.Add(dir, "developer", "Env")
	if err != nil {
		t.Fatal(err)
	}
	bad := envFilePreset{fail: true}
	c := newTestClient(t, hostConfig{workspaces: registry, tempParent: parent, presets: []agentPreset{{id: "agy", adapter: bad}}})
	r := newSessionReader(c)
	msg := startMessage(registered.ID)
	msg["agent"] = "agy"
	r.send(msg)
	r.expect("error")
	if entries, _ := os.ReadDir(parent); len(entries) != 0 {
		t.Fatalf("failed start left %v", entries)
	}
}

func TestWithSessionEnvDirScopesAGenericCLIOnly(t *testing.T) {
	cli := adapter.GenericCLI{TempDir: "/shared"}
	if !writesSessionEnv(cli) {
		t.Fatal("generic CLI writes session-env.json")
	}
	if got := withSessionEnvDir(cli, "/own").(adapter.GenericCLI).TempDir; got != "/own" {
		t.Fatalf("TempDir = %q", got)
	}
	for name, other := range map[string]session.Adapter{
		"claude": adapter.Claude{}, "codex": adapter.Codex{}, "other": testPreset{},
	} {
		if writesSessionEnv(other) {
			t.Errorf("%s writes no session-env.json", name)
		}
	}
}
