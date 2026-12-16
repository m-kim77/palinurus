package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestStorePersistsOnlyLocalPaths(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := NewStore(filepath.Join(home, "state", "workspaces.json"), home)
	first, err := store.Add(dir, "developer", "Project")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.MarkUsed(first.ID); err != nil {
		t.Fatal(err)
	}
	canonical, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	reopened := NewStore(store.path, home)
	stored, err := reopened.Lookup(first.ID)
	if err != nil || stored.Path != canonical || stored.LastUsed.Before(first.LastUsed) {
		t.Fatalf("lookup = %+v, %v", stored, err)
	}
	list, err := reopened.List()
	if err != nil || len(list) != 1 || list[0].ID != first.ID {
		t.Fatalf("list = %+v, %v", list, err)
	}
	raw, err := json.Marshal(list)
	if err != nil || strings.Contains(string(raw), "path") || strings.Contains(string(raw), canonical) {
		t.Fatalf("public list = %s, %v", raw, err)
	}
	info, err := os.Stat(store.path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("registry permissions = %o", info.Mode().Perm())
	}
	if _, err := reopened.Lookup("unknown"); !errors.Is(err, ErrUnknownID) {
		t.Fatalf("unknown workspace lookup = %v", err)
	}
}

func TestStoreChecksFolderIdentityAndMode(t *testing.T) {
	home := t.TempDir()
	store := NewStore(filepath.Join(home, "workspaces.json"), home)
	dir := t.TempDir()
	alias := filepath.Join(home, "project")
	homeLink := filepath.Join(dir, "home")
	if err := os.Symlink(dir, alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(home, homeLink); err != nil {
		t.Fatal(err)
	}
	for _, prohibited := range []string{"/", home, homeLink} {
		if _, err := store.Add(prohibited, "developer", "Prohibited"); !errors.Is(err, ErrFolder) {
			t.Fatalf("prohibited folder %q: %v", prohibited, err)
		}
	}
	if _, err := store.Add(dir, "invalid", "Project"); !errors.Is(err, ErrMode) {
		t.Fatalf("unknown mode: %v", err)
	}
	first, err := store.Add(dir, "developer", "Project")
	if err != nil {
		t.Fatal(err)
	}
	second, err := store.Add(alias, "developer", "Alias")
	if err != nil || second.ID != first.ID {
		t.Fatalf("same folder = %+v, %v", second, err)
	}
	if _, err := store.Add(alias, "assistant", "Alias"); !errors.Is(err, ErrModeConflict) {
		t.Fatalf("other mode for same folder: %v", err)
	}
}

func TestRenameAndRemoveDoNotModifyWorkspaceFiles(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	store := NewStore(filepath.Join(home, "workspaces.json"), home)
	original, err := store.Add(dir, "assistant", "Original")
	if err != nil {
		t.Fatal(err)
	}
	settingsDir := filepath.Join(dir, ".claude")
	if err := os.Mkdir(settingsDir, 0700); err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(settingsDir, "settings.json")
	if err := os.WriteFile(settings, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.Rename(original.ID, "  New name  "); err != nil {
		t.Fatal(err)
	}
	renamed, err := store.Lookup(original.ID)
	expected := original
	expected.Name = "New name"
	if err != nil || renamed.Summary != expected {
		t.Fatalf("renamed workspace = %+v, %v; want %+v", renamed.Summary, err, expected)
	}
	removed, err := store.Remove(original.ID)
	if err != nil || removed.ID != original.ID || removed.Mode != "assistant" {
		t.Fatalf("removed record = %+v, %v", removed, err)
	}
	if _, err := store.Lookup(original.ID); !errors.Is(err, ErrUnknownID) {
		t.Fatalf("removed workspace lookup = %v", err)
	}
	if contents, err := os.ReadFile(settings); err != nil || string(contents) != "{}" {
		t.Fatalf("workspace settings = %q, %v", contents, err)
	}
}

func TestConcurrentWorkspaceRegistrations(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, "workspaces.json")
	dirs := []string{t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()}
	var group sync.WaitGroup
	for _, dir := range dirs {
		group.Go(func() {
			if _, err := NewStore(path, home).Add(dir, "developer", "Project"); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	list, err := NewStore(path, home).List()
	if err != nil || len(list) != len(dirs) {
		t.Fatalf("list after concurrent writes = %+v, %v", list, err)
	}
}
