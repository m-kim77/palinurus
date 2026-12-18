package session

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

func TestProofSecretIsRandomAndWrittenOnlyToTheMCPFolder(t *testing.T) {
	root := t.TempDir()
	mcp := filepath.Join(root, sandbox.SessionMCPName)
	if err := os.Mkdir(mcp, 0o700); err != nil {
		t.Fatal(err)
	}
	request := StartRequest{EnvRoot: root}
	a, err := newProofSecret()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := newProofSecret()
	if len(a) != 64 || a == b {
		t.Fatalf("secrets %q %q", a, b)
	}
	if err := writeProofSecret(request, a); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(mcp, sandbox.SessionSecretFile)
	info, err := os.Stat(file)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("file: %v, %v", info, err)
	}
	if raw, _ := os.ReadFile(file); string(raw) != a {
		t.Fatal("wrong content")
	}
	// A second write never replaces a file that is there (O_EXCL): a planted file is an error.
	if err := writeProofSecret(request, b); err == nil {
		t.Fatal("overwrote the secret file")
	}
}

func TestSessionWithoutAFolderWritesNoSecretFile(t *testing.T) {
	if err := writeProofSecret(StartRequest{}, "x"); err != nil {
		t.Fatal(err)
	}
}

func TestPrepareMCPNamesTheFolderButNeverHoldsTheSecret(t *testing.T) {
	root := t.TempDir()
	s := &Session{secret: strings.Repeat("ab", 32), StartRequest: StartRequest{EnvRoot: root}}
	var spec LaunchSpec
	s.PrepareMCP(&spec)
	if spec.MCPEnv[sandbox.SessionDirEnv] != root {
		t.Fatalf("env = %v", spec.MCPEnv)
	}
	for k, v := range spec.MCPEnv {
		if strings.Contains(v, s.secret) {
			t.Fatalf("%s holds the secret", k)
		}
	}
}
