package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/sandbox"
)

func TestOpenTempRootRemovesOnlyFoldersOfDeadHelpers(t *testing.T) {
	parent := t.TempDir()
	dead := filepath.Join(parent, tempRootPrefix+"111-abc")
	live := filepath.Join(parent, tempRootPrefix+"222-abc")
	unrelated := filepath.Join(parent, "palinurus-other-111-abc")
	malformed := filepath.Join(parent, tempRootPrefix+"notapid-abc")
	looseFile := filepath.Join(parent, tempRootPrefix+"111-file")
	for _, dir := range []string{dead, live, unrelated, malformed} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	secret := filepath.Join(dead, "palinurus-claude-mcp-1.json")
	for _, file := range []string{secret, looseFile} {
		if err := os.WriteFile(file, []byte("token"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	alive := func(pid int) bool { return pid == 222 }

	root, err := openTempRoot(parent, 333, alive)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(secret); !os.IsNotExist(err) {
		t.Fatalf("the dead helper's token file is still there: %v", err)
	}
	for _, kept := range []string{live, unrelated, malformed, looseFile} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("%s was removed: %v", filepath.Base(kept), err)
		}
	}
	info, err := os.Stat(root)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("new root: mode %v, err %v", info.Mode().Perm(), err)
	}
	if !strings.HasPrefix(filepath.Base(root), tempRootPrefix+"333-") {
		t.Fatalf("new root %q does not carry the pid", root)
	}
}

func TestProcessAlive(t *testing.T) {
	if !processAlive(os.Getpid()) {
		t.Fatal("this process is reported as gone")
	}
	if !processAlive(1) {
		t.Fatal("pid 1 (another user's process) is reported as gone")
	}
}

func TestOpenTempRootSweepsSessionFoldersOfDeadHelpers(t *testing.T) {
	parent := t.TempDir()
	dead := filepath.Join(parent, sandbox.SessionDirPrefix+"111-abcdef")
	live := filepath.Join(parent, sandbox.SessionDirPrefix+"222-abcdef")
	odd := filepath.Join(parent, sandbox.SessionDirPrefix+"111-notours")
	for _, dir := range []string{filepath.Join(dead, "t"), live, odd} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := openTempRoot(parent, 333, func(pid int) bool { return pid == 222 }); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dead); !os.IsNotExist(err) {
		t.Fatalf("dead session folder kept: %v", err)
	}
	for _, kept := range []string{live, odd} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("%s was removed: %v", filepath.Base(kept), err)
		}
	}
}
